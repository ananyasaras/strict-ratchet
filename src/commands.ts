import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TirionLauncher } from "./fixer.js";
import type { Exec } from "./exec.js";
import { GhOps, type RepoInfo } from "./gh.js";
import { GitOps } from "./git.js";
import { fileId, harvestRepo, isTestPath, itemRank, type HarvestItem } from "./harvest/harvest.js";
import { processItem, reconcileFork, type FlowDeps, type ItemOutcome } from "./item/flow.js";
import { Ledger } from "./ledger/ledger.js";
import { RunLog, defaultLogPath } from "./log/runLog.js";
import { RunRecorder } from "./omega/runRecorder.js";
import { runTriagePipeline } from "./omega/pipeline.js";
import { openQueue } from "./omega/queue.js";
import { SonarClient } from "./sonar.js";
import { createTriageClassifier, type Classifier } from "./triage/classifier.js";
import { createOmega } from "@future-agi/omega-core";
import { FileDurableRunStore } from "@future-agi/omega-core";

const TEMPLATES = fileURLToPath(new URL("../templates/fork/", import.meta.url));

export interface CommonOpts {
  /** The fork, owner/name. */
  repo: string;
  /** Tirion Provider profile to use for every build turn. */
  providerProfile: string;
  /** The GitHub owner the fork must belong to. Upstream is never touched. */
  owner: string;
  stateDir: string;
  sonarOrg: string;
  sonarProjectKey: string;
}

export class UsageError extends Error {}

const PLACEHOLDER = /<.*>|^$/;

function requireAbsolute(stateDir: string): void {
  if (!isAbsolute(stateDir)) throw new UsageError(`state dir must be an absolute path, got ${stateDir}`);
}

export function requireSonarKey(key: string): void {
  if (PLACEHOLDER.test(key)) throw new UsageError("SonarQube project key for the fork is not set (--sonar-project or SONAR_FORK_PROJECT_KEY)");
}

/** Installs the fork's dependencies once; the harvest and the verifier need its TypeScript and types. */
async function ensureDeps(exec: Exec, dir: string): Promise<void> {
  if (existsSync(join(dir, "node_modules"))) return;
  const r = await exec("npm", ["ci"], { cwd: dir, timeoutMs: 900_000 });
  if (r.code !== 0) throw new UsageError(`npm ci failed in ${dir}: ${r.stderr.trim().slice(0, 200)}`);
}

export function render(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (m, k: string) => vars[k] ?? m);
}

/** The fork, verified: it must be a fork owned by `owner`. Anything else is refused. */
export async function checkedFork(gh: GhOps, opts: CommonOpts): Promise<RepoInfo> {
  const info = await gh.repoInfo(opts.repo);
  if (!info.isFork) throw new UsageError(`${info.nameWithOwner} is not a fork`);
  if (!info.defaultBranch) throw new UsageError(`could not detect the default branch of ${info.nameWithOwner}`);
  if (info.nameWithOwner.split("/")[0] !== opts.owner) throw new UsageError(`${info.nameWithOwner} is not owned by ${opts.owner}`);
  return info;
}

export interface InitForkResult {
  prUrl: string | undefined;
  skipped: boolean;
}

/**
 * The ratchet check, as a shell script. It is rendered verbatim into the workflow's step and run unchanged by
 * init-fork (with RATCHET_COUNT_ONLY=1) to compute the baseline, so CI and baseline always use the same command.
 * Strict-only errors = (tsc --strict errors) - (tsc errors under the repo's own config), .github/ excluded.
 * The limit is the lower of the committed seed and the count at HEAD^1 (a PR's base, or the previous commit on
 * push), so item PRs never edit a shared baseline file and cannot conflict over it.
 */
export const RATCHET_SCRIPT = [
  `count() { npx --no-install tsc --noEmit --pretty false "$@" | grep 'error TS' | grep -vc '^\\.github/' || true; }`,
  `strict=$(count --strict)`,
  `base=$(count)`,
  `only=$((strict - base))`,
  `if [ "$only" -lt 0 ]; then only=0; fi`,
  `if [ "\${RATCHET_COUNT_ONLY:-}" = 1 ]; then echo "$only"; exit 0; fi`,
  `baseline=$(sed -E 's/.*"total": *([0-9]+).*/\\1/' .github/ratchet-baseline.json)`,
  `if git rev-parse -q --verify HEAD^1 >/dev/null 2>&1; then`,
  `  tmp=$(mktemp -d)`,
  `  git worktree add -q --detach "$tmp/parent" HEAD^1`,
  `  ln -s "$PWD/node_modules" "$tmp/parent/node_modules"`,
  `  parent=$(cd "$tmp/parent" && echo $(( $(count --strict) - $(count) )))`,
  `  git worktree remove --force "$tmp/parent"`,
  `  rm -rf "$tmp"`,
  `  if [ "$parent" -lt 0 ]; then parent=0; fi`,
  `  if [ "$parent" -lt "$baseline" ]; then baseline=$parent; fi`,
  `fi`,
  `echo "strict-only errors: $only (baseline $baseline)"`,
  `if [ "$only" -gt "$baseline" ]; then echo "Ratchet check failed: strict-only errors rose." >&2; exit 1; fi`,
].join("\n");

async function countStrictOnly(exec: Exec, wt: string): Promise<number> {
  const r = await exec("bash", ["-c", `RATCHET_COUNT_ONLY=1\n${RATCHET_SCRIPT}`], { cwd: wt, timeoutMs: 600_000 });
  const n = Number(r.stdout.trim());
  if (r.code !== 0 || !Number.isInteger(n)) throw new UsageError(`baseline count failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
  return n;
}

/** The CI test command, writing coverage/lcov.info for Sonar. */
function testWithCoverage(pkg: { scripts?: Record<string, string>; devDependencies?: Record<string, string> }): string {
  const test = pkg.scripts?.["test"];
  if (!test) return "echo no test script";
  // mocha takes no Jest coverage flags: nyc wraps it. The repo's own thresholds are not what this job checks.
  if (/\bmocha\b/.test(test) && pkg.devDependencies?.["nyc"]) return "npx --no-install nyc --reporter=lcov --reporter=text-summary --check-coverage=false npm test";
  return "npm test -- --coverage --coverageReporters=lcov --coverageReporters=text";
}

/** Opens a PR on the fork that adds the CI workflow, the ratchet check and sonar-project.properties. */
export async function initFork(opts: CommonOpts, exec: Exec, log: RunLog, baselineTotal?: number): Promise<InitForkResult> {
  requireSonarKey(opts.sonarProjectKey);
  requireAbsolute(opts.stateDir);
  const gh = new GhOps(exec);
  const git = new GitOps(exec);
  const fork = await checkedFork(gh, opts);
  const base = fork.defaultBranch;
  if (await gh.fileExists(fork.nameWithOwner, ".github/workflows/ratchet-ci.yml", base)) {
    log.append("init_fork.skip", { repo: fork.nameWithOwner, reason: "workflow already on default branch" });
    return { prUrl: undefined, skipped: true };
  }
  const repoDir = join(opts.stateDir, "clones", fork.nameWithOwner.replace("/", "__"));
  await git.ensureClone(`${fork.url}.git`, repoDir);
  await ensureDeps(exec, repoDir);
  const wt = join(opts.stateDir, "worktrees", "init-ci");
  const branch = "ratchet/init-ci";
  await git.ensureWorktree(repoDir, wt, branch, base);
  // A rerun continues our own PR branch (a normal fast-forward push), never a rebuild of it.
  if ((await git.remoteSha(wt, branch)) !== undefined) await git.resetTo(wt, `origin/${branch}`);

  const pkg = JSON.parse(readFileSync(join(wt, "package.json"), "utf8")) as { scripts?: Record<string, string>; devDependencies?: Record<string, string> };
  const vars = {
    BASE_BRANCH: base,
    BUILD_CMD: pkg.scripts?.["build"] ? "npm run build" : "echo no build script",
    TEST_CMD: testWithCoverage(pkg),
    SONAR_ORG: opts.sonarOrg,
    SONAR_PROJECT_KEY: opts.sonarProjectKey,
    RATCHET_SCRIPT: RATCHET_SCRIPT.split("\n").join("\n          "),
  };
  const put = (name: string, dest: string, rendered: boolean) => {
    const target = join(wt, dest);
    mkdirSync(dirname(target), { recursive: true });
    if (rendered) writeFileSync(target, render(readFileSync(join(TEMPLATES, name), "utf8"), vars));
    else copyFileSync(join(TEMPLATES, name), target);
  };
  put("ratchet-ci.yml", ".github/workflows/ratchet-ci.yml", true);
  // The baseline comes from the exact script and install CI runs, never from our own TypeScript.
  const total = baselineTotal ?? (await countStrictOnly(exec, wt));
  writeFileSync(join(wt, ".github/ratchet-baseline.json"), JSON.stringify({ total }) + "\n");
  const files = [".github/workflows/ratchet-ci.yml", ".github/ratchet-baseline.json"];
  const legacy = join(wt, ".github/ratchet-check.mjs");
  if (existsSync(legacy)) {
    rmSync(legacy);
    files.push(".github/ratchet-check.mjs");
  }
  if (!existsSync(join(wt, "sonar-project.properties"))) {
    put("sonar-project.properties", "sonar-project.properties", true);
    files.push("sonar-project.properties");
  }
  await git.commitFile(wt, files, "Add ratchet CI workflow and SonarQube config");
  const pushed = await git.push(wt, branch);
  const { pr, created } = await gh.ensurePr(fork.nameWithOwner, branch, base, "Add ratchet CI workflow", "Adds build, tests with coverage, a ratchet check and a SonarQube scan.");
  log.append("init_fork.pr", { repo: fork.nameWithOwner, pr: pr.number, url: pr.url, created, pushed, baseline: total });
  return { prUrl: pr.url, skipped: false };
}

export interface RunOpts extends CommonOpts {
  maxItems: number;
  /** Sleep until a reported usage-limit reset and retry. */
  wait: boolean;
  /** Absolute clock deadline for work started by a bounded night run. */
  deadlineAt?: number;
}

export interface RunReport {
  fork: string;
  items: { fileId: string; file: string; outcome: ItemOutcome }[];
  /** Parked and human items by reason code. */
  reasons: Record<string, number>;
  reconciled?: { merged: string[]; checked: number; alreadyRecorded: number };
}

export function reasonCounts(items: RunReport["items"]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const i of items) {
    const s = i.outcome.stop;
    if (s && (s.kind === "parked" || s.kind === "human")) counts[s.code ?? (s.kind === "parked" ? "fixer_failed" : "manual_review")] = (counts[s.code ?? (s.kind === "parked" ? "fixer_failed" : "manual_review")] ?? 0) + 1;
  }
  return counts;
}

/** Items the triage marked `fix` that the ledger still has in a resumable state, in queue order. */
export function selectItems(queue: ReturnType<typeof openQueue>, ledger: Ledger, repo: string, fresh: HarvestItem[] = []): HarvestItem[] {
  // patched, pushed and pr_open are only left behind by a killed run; its checkpoint resumes at the next step.
  const resumable = new Set(["queued", "fixing", "patched", "pushed", "pr_open", "waiting_for_reset", "gate_pending"]);
  return queue
    .list({ state: "done" })
    .filter((q) => q.result?.["outcome"] === "fix")
    .map((q) => q.payload as unknown as HarvestItem)
    .sort(
      (a, b) =>
        Number(isTestPath(a.file)) - Number(isTestPath(b.file)) ||
        itemRank(fresh.find((f) => f.fileId === a.fileId) ?? a) - itemRank(fresh.find((f) => f.fileId === b.fileId) ?? b),
    )
    .filter((p) => p.repo === repo)
    .filter((p) => {
      const e = ledger.list().find((l) => l.repo === p.repo && l.file === p.file);
      return e !== undefined && resumable.has(e.state);
    });
}

export interface RunDeps {
  exec: Exec;
  classifier?: Classifier;
  sonar?: SonarClient;
  tirion?: TirionLauncher;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  gateTimeoutMs?: number;
  pollMs?: number;
}

/** Harvests the fork's default branch and records its strict-only error total as the repo's baseline in the ledger. */
export async function recordBaseline(opts: RunOpts, exec: Exec, log: RunLog): Promise<number> {
  requireAbsolute(opts.stateDir);
  const gh = new GhOps(exec);
  const git = new GitOps(exec);
  const fork = await checkedFork(gh, opts);
  mkdirSync(opts.stateDir, { recursive: true });
  const repoDir = join(opts.stateDir, "clones", fork.nameWithOwner.replace("/", "__"));
  await git.ensureClone(`${fork.url}.git`, repoDir);
  await git.fastForward(repoDir, fork.defaultBranch);
  await ensureDeps(exec, repoDir);
  const total = harvestRepo(fork.nameWithOwner, resolve(repoDir)).items.reduce((n, i) => n + i.strictErrors, 0);
  const ledger = new Ledger(join(opts.stateDir, "ledger.sqlite"));
  try {
    ledger.addBaseline(fork.nameWithOwner, total);
  } finally {
    ledger.close();
  }
  log.append("night.baseline", { repo: fork.nameWithOwner, total });
  return total;
}

/** A `running` run idle this long belongs to a dead worker. */
const STALE_RUN_MS = 60_000;

/** harvest -> triage -> (per item) fix -> verify -> PR -> gate -> merge. */
export async function runFork(opts: RunOpts, deps: RunDeps, log?: RunLog): Promise<RunReport> {
  if (opts.providerProfile.trim() === "" || /\s/.test(opts.providerProfile)) throw new UsageError("a valid --provider-profile is required");
  requireSonarKey(opts.sonarProjectKey);
  requireAbsolute(opts.stateDir);
  const exec = deps.exec;
  const gh = new GhOps(exec);
  const git = new GitOps(exec);
  const runLog = log ?? new RunLog(defaultLogPath(new Date(), join(opts.stateDir, "logs")));
  runLog.append("run.start", { repo: opts.repo, providerProfile: opts.providerProfile });
  const fork = await checkedFork(gh, opts);
  mkdirSync(opts.stateDir, { recursive: true });
  const repoDir = join(opts.stateDir, "clones", fork.nameWithOwner.replace("/", "__"));
  await git.ensureClone(`${fork.url}.git`, repoDir);
  // Harvest the fork's current default branch, not the checkout from the first clone.
  if (!(await git.fastForward(repoDir, fork.defaultBranch))) runLog.append("clone.not_fast_forwarded", { repo: fork.nameWithOwner });
  await ensureDeps(exec, repoDir);

  const ledger = new Ledger(join(opts.stateDir, "ledger.sqlite"));
  const queue = openQueue(join(opts.stateDir, "queue.jsonl"));
  const result = harvestRepo(fork.nameWithOwner, resolve(repoDir));
  runLog.append("harvest.done", { repo: fork.nameWithOwner, items: result.items.length });
  await runTriagePipeline([result], { ledger, queue, log: runLog, classifier: deps.classifier ?? (await createTriageClassifier(runLog)) });

  // Omega encrypts its run store with a key file; keep it inside the (gitignored) state dir, not in $HOME.
  process.env["OMEGA_HOME"] ??= join(resolve(opts.stateDir), "omega");
  const app = createOmega({});
  const recorder = new RunRecorder(app.runtime, new FileDurableRunStore(join(opts.stateDir, "runs.json")));
  const flowDeps: FlowDeps = {
    ledger,
    log: runLog,
    git,
    gh,
    sonar: deps.sonar ?? new SonarClient(opts.sonarProjectKey, process.env["SONAR_TOKEN"]),
    tirion: deps.tirion ?? new TirionLauncher(exec, opts.providerProfile),
    exec,
    recorder,
    fork,
    repoDir,
    stateDir: opts.stateDir,
    now: deps.now,
    sleep: deps.sleep,
    gateTimeoutMs: deps.gateTimeoutMs,
    pollMs: deps.pollMs,
    deadlineAt: opts.deadlineAt,
  };
  // Stale-run recovery first (a killed worker leaves `running` records), then reconcile with GitHub.
  const recovered = await recorder.recoverStale(STALE_RUN_MS);
  if (recovered.length > 0) runLog.append("run.recovered", { fileIds: recovered });
  const report: RunReport = { fork: fork.nameWithOwner, items: [], reasons: {} };
  const now = deps.now ?? (() => new Date());
  const budgetRemaining = () => opts.deadlineAt === undefined || now().getTime() < opts.deadlineAt;
  if (budgetRemaining()) report.reconciled = await reconcileFork(flowDeps);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (const item of selectItems(queue, ledger, fork.nameWithOwner, result.items).slice(0, opts.maxItems)) {
    if (!budgetRemaining()) break;
    let out = await processItem(item, flowDeps);
    if (out.stop?.kind === "wait" && opts.wait && out.waitUntil) {
      await sleep(Math.max(0, Date.parse(out.waitUntil) - (deps.now ?? (() => new Date()))().getTime()));
      out = await processItem(item, flowDeps);
    }
    report.items.push({ fileId: item.fileId, file: item.file, outcome: out });
  }
  report.reasons = reasonCounts(report.items);
  ledger.close();
  return report;
}

export interface RequeueOpts {
  fileId: string;
  stateDir: string;
  repo?: string;
}

/**
 * Resets one parked (or pr_for_human) item to queued and removes its stale worktree, branch and saved context.
 * Only paths under the absolute state dir are touched.
 */
export async function requeueItem(opts: RequeueOpts, exec: Exec, log: RunLog): Promise<{ file: string; removedWorktree: boolean }> {
  requireAbsolute(opts.stateDir);
  if (!/^[0-9a-f]{12}$/.test(opts.fileId)) throw new UsageError(`not a file id: ${opts.fileId}`);
  const state = resolve(opts.stateDir);
  const ledger = new Ledger(join(state, "ledger.sqlite"));
  try {
    const ctxPath = join(state, "items", `${opts.fileId}.json`);
    if (!existsSync(ctxPath)) throw new UsageError(`no saved item ${opts.fileId} in ${state}`);
    const ctx = JSON.parse(readFileSync(ctxPath, "utf8")) as { repo: string; file: string; branch: string };
    const entry = ledger.list().find((l) => l.repo === ctx.repo && l.file === ctx.file);
    if (!entry) throw new UsageError(`no ledger entry for ${ctx.repo}/${ctx.file}`);
    if (entry.state !== "parked" && entry.state !== "pr_for_human") throw new UsageError(`${ctx.file} is ${entry.state}, only parked or pr_for_human items can be requeued`);
    const wt = join(state, "worktrees", opts.fileId);
    const clone = join(state, "clones", ctx.repo.replace("/", "__"));
    const had = existsSync(wt);
    if (existsSync(join(clone, ".git"))) {
      await exec("git", ["worktree", "remove", "--force", wt], { cwd: clone });
      await exec("git", ["worktree", "prune"], { cwd: clone });
      await exec("git", ["branch", "-D", `ratchet/${opts.fileId}`], { cwd: clone });
    }
    rmSync(wt, { recursive: true, force: true });
    for (const ext of ["json", "cp.json"]) rmSync(join(state, "items", `${opts.fileId}.${ext}`), { force: true });
    if (existsSync(join(clone, ".git"))) {
      // Our own branch only: a stale remote history would reject the next normal push.
      await exec("git", ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", "push", "origin", "--delete", `ratchet/${opts.fileId}`], { cwd: clone });
    }
    if (entry.state === "pr_for_human") ledger.transition(entry.id, "parked");
    ledger.transition(entry.id, "queued");
    log.append("item.requeued", { fileId: opts.fileId, repo: ctx.repo, file: ctx.file, removedWorktree: had });
    return { file: ctx.file, removedWorktree: had };
  } finally {
    ledger.close();
  }
}

export interface RequeueMatchOpts {
  match: string;
  since: Date;
  stateDir: string;
  logDirs: string[];
}

/** Requeues only currently parked records whose fixer.end detail literally contains `match` after `since`. */
export async function requeueMatching(opts: RequeueMatchOpts, exec: Exec, log: RunLog): Promise<string[]> {
  requireAbsolute(opts.stateDir);
  if (!opts.match) throw new UsageError("--match must not be empty");
  if (Number.isNaN(opts.since.getTime())) throw new UsageError("--since must be an ISO date");
  const ledger = new Ledger(join(resolve(opts.stateDir), "ledger.sqlite"));
  let parked: Set<string>;
  try {
    parked = new Set(ledger.list("parked").map((e) => fileId(e.repo, e.file)));
  } finally {
    ledger.close();
  }
  const ids = new Set<string>();
  for (const dir of opts.logDirs) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((f) => f.endsWith(".jsonl"))) {
      for (const line of readFileSync(join(dir, name), "utf8").split("\n")) {
        try {
          const event = JSON.parse(line) as { event?: string; ts?: string; detail?: string; fileId?: string };
          if (event.event === "fixer.end" && typeof event.ts === "string" && Date.parse(event.ts) >= opts.since.getTime() && typeof event.detail === "string" && event.detail.includes(opts.match) && typeof event.fileId === "string" && parked.has(event.fileId)) ids.add(event.fileId);
        } catch {
          // Ignore torn or unrelated log lines.
        }
      }
    }
  }
  const files: string[] = [];
  for (const id of ids) files.push((await requeueItem({ fileId: id, stateDir: opts.stateDir }, exec, log)).file);
  return files;
}

export interface RequeueUntriedOpts {
  stateDir: string;
  logDirs: string[];
}

/** Requeues parked files the fixer never started on (no `fixer.start` in any log, no Tirion session on record). */
export async function requeueUntried(opts: RequeueUntriedOpts, exec: Exec, log: RunLog): Promise<string[]> {
  requireAbsolute(opts.stateDir);
  const state = resolve(opts.stateDir);
  const tried = new Set<string>();
  for (const dir of opts.logDirs) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((f) => f.endsWith(".jsonl"))) {
      for (const line of readFileSync(join(dir, name), "utf8").split("\n")) {
        try {
          const event = JSON.parse(line) as { event?: string; fileId?: string };
          if (event.event === "fixer.start" && typeof event.fileId === "string") tried.add(event.fileId);
        } catch {
          // Ignore torn or unrelated log lines.
        }
      }
    }
  }
  const ledger = new Ledger(join(state, "ledger.sqlite"));
  let parked: { id: number; repo: string; file: string }[];
  try {
    parked = ledger.list("parked");
  } finally {
    ledger.close();
  }
  const files: string[] = [];
  for (const e of parked) {
    const id = fileId(e.repo, e.file);
    if (tried.has(id)) continue;
    const ctxPath = join(state, "items", `${id}.json`);
    if (existsSync(ctxPath)) {
      if (((JSON.parse(readFileSync(ctxPath, "utf8")) as { sessions?: unknown[] }).sessions?.length ?? 0) > 0) continue;
      files.push((await requeueItem({ fileId: id, stateDir: state }, exec, log)).file);
      continue;
    }
    const l = new Ledger(join(state, "ledger.sqlite"));
    try {
      l.transition(e.id, "queued");
    } finally {
      l.close();
    }
    log.append("item.requeued", { fileId: id, repo: e.repo, file: e.file, removedWorktree: false });
    files.push(e.file);
  }
  return files;
}

/** Requeues parked files whose verdict is a plain fixer failure, not lint, emitted JS, a banned pattern or errors left. */
export async function requeueFixerFailed(opts: { stateDir: string }, exec: Exec, log: RunLog): Promise<string[]> {
  requireAbsolute(opts.stateDir);
  const state = resolve(opts.stateDir);
  const ledger = new Ledger(join(state, "ledger.sqlite"));
  let parked: { repo: string; file: string }[];
  try {
    parked = ledger.list("parked");
  } finally {
    ledger.close();
  }
  const files: string[] = [];
  for (const e of parked) {
    const id = fileId(e.repo, e.file);
    const ctxPath = join(state, "items", `${id}.json`);
    if (!existsSync(ctxPath)) continue;
    const stop = (JSON.parse(readFileSync(ctxPath, "utf8")) as { stop?: { reason?: string } }).stop;
    if (typeof stop?.reason !== "string" || !stop.reason.startsWith("fixer failed")) continue;
    files.push((await requeueItem({ fileId: id, stateDir: state }, exec, log)).file);
  }
  return files;
}
