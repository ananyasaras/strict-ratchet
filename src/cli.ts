#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULTS, nightWithReport, type NightOpts } from "./night.js";
import { parseRepos, ReposError } from "./repos.js";
import { reportNow } from "./report.js";
import { GhOps } from "./gh.js";
import { plugWorker, runPlugTest } from "./plugtest.js";
import { initFork, recordBaseline, requeueItem, requeueMatching, requeueFixerFailed, requeueUntried, runFork, UsageError, type CommonOpts, type InitForkResult, type RunOpts, type RunReport } from "./commands.js";
import { join, resolve } from "node:path";
import { harvestRepo } from "./harvest/harvest.js";
import { PathError, resolveConfigFile, resolveStateDirIn } from "./safePath.js";
import { parseEnv, PROJECT_ROOT, resolveStateDir } from "./config.js";
import { realExec } from "./exec.js";
import { RunLog, defaultLogPath, renderMissingLogs } from "./log/runLog.js";
import { preflightTirion, TirionLauncher } from "./fixer.js";

export const COMMANDS = ["init-fork", "harvest", "run", "requeue", "night", "plug-test", "report", "scan", "render-logs"] as const;
export type Command = (typeof COMMANDS)[number];

function isCommand(value: string | undefined): value is Command {
  return (COMMANDS as readonly string[]).includes(value ?? "");
}

export interface CliDeps {
  initFork(opts: CommonOpts): Promise<InitForkResult>;
  run(opts: RunOpts): Promise<RunReport>;
  plugTest?(runs: number): Promise<{ ok: boolean; lines: string[] }>;
  night?(opts: NightOpts, log: RunLog, runsDir: string): Promise<string[]>;
  report?(stateDir: string, runsDir: string, since: Date | undefined): { md: string; html: string };
  requeue?(fileId: string, stateDir: string): Promise<{ file: string; removedWorktree: boolean }>;
  scan?(path: string): string[];
  requeueFixerFailed?(stateDir: string): Promise<string[]>;
  renderLogs?(runsDir: string): string[];
  requeueUntried?(stateDir: string, logDirs: string[]): Promise<string[]>;
  requeueMatching?(match: string, since: Date, stateDir: string, logDirs: string[]): Promise<string[]>;
  preflight?(providerProfile: string, env: Record<string, string | undefined>): Promise<void>;
  env: Record<string, string | undefined>;
}

function defaultDeps(): CliDeps {
  const envPath = join(PROJECT_ROOT, ".env");
  const fileEnv = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
  return {
    env: { ...fileEnv, ...process.env },
    preflight: (providerProfile, env) => preflightTirion(env, new TirionLauncher(realExec, providerProfile)),
    initFork: (o) => initFork(o, realExec, new RunLog(defaultLogPath(new Date(), `${o.stateDir}/logs`))),
    run: (o) => runFork(o, { exec: realExec }),
    night: (o, log, runsDir) =>
      nightWithReport(
        o,
        {
          runFork: (ro, l) => runFork(ro, { exec: realExec }, l),
          syncFork: (repo) => new GhOps(realExec).syncFork(repo),
          baseline: (ro, l) => recordBaseline(ro, realExec, l),
          preflight: async (profiles) => {
            for (const profile of profiles) await preflightTirion({ ...fileEnv, ...process.env }, new TirionLauncher(realExec, profile));
          },
          board: async (stateDir, runsDir) => {
            const mod = (await import(pathToFileURL(join(PROJECT_ROOT, "ui", "board.mjs")).href)) as { buildBoard(o: { stateDir: string; runsDir: string }): string };
            return mod.buildBoard({ stateDir, runsDir });
          },
          now: () => new Date(),
          sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
        },
        log,
        runsDir,
      ),
    report: (stateDir, runsDir, since) => reportNow(stateDir, runsDir, since, new Date()),
    requeue: (id, stateDir) => requeueItem({ fileId: id, stateDir }, realExec, new RunLog(defaultLogPath(new Date(), `${stateDir}/logs`))),
    scan: scanRepo,
    requeueFixerFailed: (stateDir) => requeueFixerFailed({ stateDir }, realExec, new RunLog(defaultLogPath(new Date(), `${stateDir}/logs`))),
    renderLogs: renderMissingLogs,
    requeueUntried: (stateDir, logDirs) => requeueUntried({ stateDir, logDirs }, realExec, new RunLog(defaultLogPath(new Date(), `${stateDir}/logs`))),
    requeueMatching: (match, since, stateDir, logDirs) => requeueMatching({ match, since, stateDir, logDirs }, realExec, new RunLog(defaultLogPath(new Date(), `${stateDir}/logs`))),
  };
}

/** Strict-only errors per file of a local TypeScript repo, most errors first, with totals. Reads only; no network. */
export function scanRepo(path: string): string[] {
  const root = resolve(path);
  if (!existsSync(join(root, "tsconfig.json"))) throw new UsageError(`no tsconfig.json in ${root}`);
  const items = [...harvestRepo("local", root).items].sort((a, b) => b.strictErrors - a.strictErrors || a.file.localeCompare(b.file, "en"));
  const total = items.reduce((n, i) => n + i.strictErrors, 0);
  const width = String(items[0]?.strictErrors ?? 0).length;
  return [...items.map((i) => `${String(i.strictErrors).padStart(width)}  ${i.file}`), `${total} strict-only error${total === 1 ? "" : "s"} in ${items.length} file${items.length === 1 ? "" : "s"}`];
}

/* v8 ignore start */
async function realPlugTest(runs: number): Promise<{ ok: boolean; lines: string[] }> {
  const lines: string[] = [];
  const res = await runPlugTest(runs, fileURLToPath(import.meta.url), (l) => lines.push(l));
  const pass = res.filter((r) => r.ok).length;
  lines.push(`plug-test: ${pass}/${res.length} kill points passed`);
  return { ok: pass === res.length && res.length >= Math.min(runs, 5), lines };
}
/* v8 ignore stop */

export function commonOpts(argv: string[], env: Record<string, string | undefined>): RunOpts {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: "string" },
      owner: { type: "string" },
      "max-items": { type: "string" },
      "provider-profile": { type: "string" },
      "sonar-org": { type: "string" },
      "sonar-project": { type: "string" },
      "state-dir": { type: "string" },
      wait: { type: "boolean" },
    },
  });
  if (!values.repo) throw new UsageError("--repo <owner/fork> is required");
  const owner = values.owner ?? env["GITHUB_OWNER"] ?? values.repo.split("/")[0] ?? "";
  const maxItems = Number(values["max-items"] ?? "1");
  if (!Number.isInteger(maxItems) || maxItems < 1) throw new UsageError("--max-items must be a positive integer");
  return {
    repo: values.repo,
    owner,
    providerProfile: values["provider-profile"] ?? env["TIRION_BUILD_PROVIDER_PROFILE"] ?? "",
    stateDir: resolveStateDir(values["state-dir"]),
    sonarOrg: values["sonar-org"] ?? env["SONAR_ORG"] ?? "",
    sonarProjectKey: values["sonar-project"] ?? env["SONAR_FORK_PROJECT_KEY"] ?? "",
    maxItems,
    wait: values.wait ?? false,
  };
}

/** Returns the process exit code. Only init-fork and run do work; the other commands are stubs. */
export async function main(argv: string[], out: (line: string) => void = console.log, deps: CliDeps = defaultDeps()): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!isCommand(cmd)) {
    out(`Usage: ratchet <${COMMANDS.join("|")}>`);
    return cmd === undefined ? 0 : 2;
  }
  try {
    if (cmd === "init-fork") {
      const r = await deps.initFork(commonOpts(rest, deps.env));
      out(r.skipped ? "init-fork: workflow already present, nothing to do" : `init-fork: PR ${r.prUrl ?? ""}`);
      return 0;
    }
    if (cmd === "plug-test") {
      const { values } = parseArgs({ args: rest, options: { worker: { type: "string" }, runs: { type: "string" } } });
      if (values.worker) {
        await plugWorker(values.worker);
        return 0;
      }
      const runs = Number(values.runs ?? "5");
      if (!Number.isInteger(runs) || runs < 1) throw new UsageError("--runs must be a positive integer");
      const r = await (deps.plugTest ?? realPlugTest)(runs);
      for (const l of r.lines) out(l);
      return r.ok ? 0 : 1;
    }
    if (cmd === "night") {
      const { values } = parseArgs({ args: rest, options: { config: { type: "string" }, hours: { type: "string" }, "state-dir": { type: "string" }, "max-items": { type: "string" } } });
      const hours = Number(values.hours ?? "7");
      if (!Number.isFinite(hours) || hours <= 0 || hours > 24) throw new UsageError("--hours must be a number above 0 and at most 24");
      const maxItems = Number(values["max-items"] ?? DEFAULTS.maxItems);
      if (!Number.isInteger(maxItems) || maxItems < 1) throw new UsageError("--max-items must be a positive integer");
      // Both paths are untrusted: each is validated on its own, before any read or write, and must stay inside the project.
      const cfgPath = resolveConfigFile(PROJECT_ROOT, values.config ?? "repos.yaml");
      const stateDir = resolveStateDirIn(PROJECT_ROOT, values["state-dir"] ?? "runs/state");
      const runsDir = join(PROJECT_ROOT, "runs");
      const opts: NightOpts = { forks: parseRepos(readFileSync(cfgPath, "utf8")), hours, stateDir, maxItems, heartbeatMs: DEFAULTS.heartbeatMs, harvestEveryMs: DEFAULTS.harvestEveryMs };
      out(`provider profiles: ${[...new Set(opts.forks.map((fork) => fork.providerProfile))].join(", ")}`);
      const log = new RunLog(defaultLogPath(new Date(), runsDir));
      for (const l of await (deps.night ?? (async () => []))(opts, log, runsDir)) out(l);
      return 0;
    }
    if (cmd === "scan") {
      const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: {} });
      if (positionals.length !== 1 || !positionals[0]) throw new UsageError("usage: ratchet scan <path>");
      for (const l of (deps.scan ?? scanRepo)(positionals[0])) out(l);
      return 0;
    }
    if (cmd === "render-logs") {
      const written = (deps.renderLogs ?? renderMissingLogs)(join(PROJECT_ROOT, "runs"));
      out(`render-logs: wrote ${written.length} readable log${written.length === 1 ? "" : "s"}`);
      for (const w of written) out(w);
      return 0;
    }
    if (cmd === "report") {
      const { values } = parseArgs({ args: rest, options: { "state-dir": { type: "string" }, since: { type: "string" } } });
      const since = values.since ? new Date(values.since) : undefined;
      if (since && Number.isNaN(since.getTime())) throw new UsageError("--since must be an ISO date");
      const r = (deps.report ?? (() => ({ md: "", html: "" })))(resolveStateDir(values["state-dir"]), join(PROJECT_ROOT, "runs"), since);
      out(`report: ${r.md}`);
      out(`report: ${r.html}`);
      return 0;
    }
    if (cmd === "requeue") {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { "state-dir": { type: "string" }, match: { type: "string" }, since: { type: "string" }, untried: { type: "boolean" }, "fixer-failed": { type: "boolean" } } });
      const stateDir = resolveStateDir(values["state-dir"]);
      if (values["fixer-failed"]) {
        if (values.match !== undefined || values.since !== undefined || values.untried || positionals.length > 0) throw new UsageError("usage: ratchet requeue --fixer-failed [--state-dir <path>]");
        const files = await (deps.requeueFixerFailed ?? (async () => []))(stateDir);
        out(`requeue: ${files.length} fixer-failed item${files.length === 1 ? "" : "s"} queued${files.length > 0 ? `: ${files.join(", ")}` : ""}`);
        return 0;
      }
      if (values.untried) {
        if (values.match !== undefined || values.since !== undefined || positionals.length > 0) throw new UsageError("usage: ratchet requeue --untried [--state-dir <path>]");
        const files = await (deps.requeueUntried ?? (async () => []))(stateDir, [join(stateDir, "logs"), join(PROJECT_ROOT, "runs")]);
        out(`requeue: ${files.length} untried item${files.length === 1 ? "" : "s"} queued${files.length > 0 ? `: ${files.join(", ")}` : ""}`);
        return 0;
      }
      if (values.match !== undefined || values.since !== undefined) {
        if (values.match === undefined || values.since === undefined || positionals.length > 0) throw new UsageError('usage: ratchet requeue --match "text" --since <ISO> [--state-dir <path>]');
        const since = new Date(values.since);
        if (Number.isNaN(since.getTime())) throw new UsageError("--since must be an ISO date");
        const files = await (deps.requeueMatching ?? (async () => []))(values.match, since, stateDir, [join(stateDir, "logs"), join(PROJECT_ROOT, "runs")]);
        out(`requeue: ${files.length} item${files.length === 1 ? "" : "s"} queued${files.length > 0 ? `: ${files.join(", ")}` : ""}`);
        return 0;
      }
      const id = positionals[0];
      if (!id) throw new UsageError("usage: ratchet requeue <fileId> [--state-dir <abs>]");
      const r = await (deps.requeue ?? (async () => ({ file: "", removedWorktree: false })))(id, stateDir);
      out(`requeue: ${r.file} queued${r.removedWorktree ? ", stale worktree removed" : ""}`);
      return 0;
    }
    if (cmd === "run") {
      const opts = commonOpts(rest, deps.env);
      if (!opts.providerProfile) throw new UsageError("--provider-profile <profile> is required for run");
      out(`provider profile: ${opts.providerProfile}`);
      await deps.preflight?.(opts.providerProfile, deps.env);
      const r = await deps.run(opts);
      out(JSON.stringify(r, null, 2));
      const counts = Object.entries(r.reasons ?? {}).map(([k, n]) => `${k}=${n}`);
      if (counts.length > 0) out(`reasons: ${counts.join(" ")}`);
      return r.items.some((i) => i.outcome.stop?.kind === "merged") ? 0 : r.items.length === 0 ? 0 : 3;
    }
  } catch (e) {
    out(`${cmd}: ${e instanceof Error ? e.message : String(e)}`);
    return e instanceof UsageError || e instanceof ReposError || e instanceof PathError ? 2 : 1;
  }
  out(`${cmd}: not implemented`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
