import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOmega, FileDurableRunStore } from "@future-agi/omega-core";
import { realExec, type Exec, type ExecResult } from "./exec.js";
import { TirionLauncher } from "./fixer.js";
import { GhOps } from "./gh.js";
import { GitOps } from "./git.js";
import { resolveGit } from "./gitPath.js";
import { fileId } from "./harvest/harvest.js";
import { processItem, reconcileFork, type FlowDeps } from "./item/flow.js";
import { Ledger } from "./ledger/ledger.js";
import { RunLog } from "./log/runLog.js";
import { RunRecorder } from "./omega/runRecorder.js";
import { SonarClient } from "./sonar.js";

/**
 * Kill-and-restart proof of the durability contract. A worker process runs one item against stubs (git is real,
 * on a local bare repo; gh, Tirion and SonarQube are stubs whose effects are recorded in files). The parent
 * SIGKILLs it at a chosen point after the item passed `fixing`, restarts it, and checks from the ledger and the
 * effect and Tirion-session records that no completed step ran twice.
 */
const REPO = "me/fork";
const FILE = "a.ts";
export const ITEM_ID = fileId(REPO, FILE);

/** Log events after `fixing` at which the parent may kill the worker. */
export const KILL_POINTS = ["fixer.start", "fix.committed", "verify.result", "git.push", "pr.ready", "sonar.gate"] as const;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const jitter = () => sleep(30 + Math.floor(Math.random() * 90));

const readJson = <T>(p: string, fallback: T): T => (existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as T) : fallback);

export interface World {
  dir: string;
  origin: string;
  state: string;
}

export function worldPaths(dir: string): World {
  return { dir, origin: join(dir, "origin"), state: join(dir, "state") };
}

function git(cwd: string, ...args: string[]): ExecResult {
  const r = spawnSync(resolveGit(), ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

/** A local bare repo standing in for the fork: one commit with a tsconfig and a file with one strict error. */
export function makeWorld(): World {
  const w = worldPaths(mkdtempSync(join(tmpdir(), "plug-")));
  const work = join(w.dir, "work");
  mkdirSync(work, { recursive: true });
  git(work, "init", "-q", "-b", "main");
  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "x" }));
  writeFileSync(join(work, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "es2020", module: "commonjs", lib: ["es2020"], noEmit: true }, include: ["*.ts"] }));
  writeFileSync(join(work, FILE), "export function f(a) { return a; }\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "init");
  git(w.dir, "clone", "-q", "--bare", work, `${w.origin}.git`);
  return w;
}

interface Effect {
  phase: "start" | "ok";
  kind: "tirion" | "pr-create" | "pr-merge" | "push";
}

/** Stub exec: gh, npm and tirion are fakes with persistent state; git runs for real. Effects are recorded. */
export function stubExec(w: World): Exec {
  const effects = join(w.dir, "effects.jsonl");
  const sessions = join(w.dir, "sessions.jsonl");
  const world = join(w.dir, "world.json");
  const rec = (e: Effect) => appendFileSync(effects, JSON.stringify(e) + "\n");
  const get = () => readJson<{ created: boolean; merged: boolean }>(world, { created: false, merged: false });
  const put = (v: { created: boolean; merged: boolean }) => writeFileSync(world, JSON.stringify(v));
  const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
  const pr = { number: 7, url: "https://example.invalid/pull/7" };
  return async (cmd, args, opts) => {
    if (cmd === "npm") return ok();
    if (cmd === "tirion") {
      rec({ phase: "start", kind: "tirion" });
      const id = `sess_${Math.random().toString(16).slice(2, 10)}`;
      appendFileSync(sessions, JSON.stringify({ t: "start", id }) + "\n");
      await sleep(400);
      const p = join(opts?.cwd ?? "", FILE);
      writeFileSync(p, readFileSync(p, "utf8").replace("(a)", "(a: number)"));
      appendFileSync(sessions, JSON.stringify({ t: "end", id }) + "\n");
      rec({ phase: "ok", kind: "tirion" });
      return ok(JSON.stringify({ outcome: { status: "ok" }, usage: { cost_usd: 0.1 }, session: id }));
    }
    if (cmd === "gh") {
      await jitter();
      const [a, b] = args;
      if (a === "repo") return ok(JSON.stringify({ nameWithOwner: REPO, url: w.origin, isFork: true, parent: { owner: { login: "up" }, name: "fork" }, defaultBranchRef: { name: "main" } }));
      if (a === "api") return { code: 1, stdout: "", stderr: "404" };
      if (a === "pr" && b === "list") return ok(JSON.stringify(get().created ? [{ ...pr, state: get().merged ? "MERGED" : "OPEN" }] : []));
      if (a === "pr" && b === "create") {
        rec({ phase: "start", kind: "pr-create" });
        put({ ...get(), created: true });
        rec({ phase: "ok", kind: "pr-create" });
        return ok();
      }
      if (a === "pr" && b === "merge") {
        rec({ phase: "start", kind: "pr-merge" });
        put({ ...get(), merged: true });
        rec({ phase: "ok", kind: "pr-merge" });
        return ok();
      }
      if (a === "pr" && b === "view") {
        return ok(
          args.includes("statusCheckRollup")
            ? JSON.stringify({ statusCheckRollup: [{ name: "ratchet-ci", status: "COMPLETED", conclusion: "SUCCESS" }] })
            : JSON.stringify({ state: get().merged ? "MERGED" : "OPEN" }),
        );
      }
      return { code: 1, stdout: "", stderr: "unhandled gh call" };
    }
    if (cmd === "git" && args.includes("push")) {
      rec({ phase: "start", kind: "push" });
      await jitter();
      const r = await realExec(cmd, args, opts);
      if (r.code === 0) rec({ phase: "ok", kind: "push" });
      return r;
    }
    return realExec(cmd, args, opts);
  };
}

/** The worker: runs the one item to its end (merged), resuming whatever a killed predecessor left. */
export async function plugWorker(dir: string): Promise<string | undefined> {
  const w = worldPaths(dir);
  const exec = stubExec(w);
  const g = new GitOps(exec);
  const repoDir = join(w.state, "clone");
  mkdirSync(w.state, { recursive: true });
  await g.ensureClone(`${w.origin}.git`, repoDir);
  const ledger = new Ledger(join(w.state, "ledger.sqlite"));
  if (!ledger.list().some((l) => l.file === FILE)) ledger.enqueue(REPO, FILE);
  process.env["OMEGA_HOME"] ??= join(w.state, "omega");
  const recorder = new RunRecorder(createOmega({}).runtime, new FileDurableRunStore(join(w.state, "runs.json")));
  const log = new RunLog(join(w.state, "log.jsonl"));
  const recovered = await recorder.recoverStale(1);
  if (recovered.length > 0) log.append("run.recovered", { fileIds: recovered });
  const deps: FlowDeps = {
    ledger,
    log,
    git: g,
    gh: new GhOps(exec),
    sonar: new SonarClient("k", undefined, async () => ({ ok: true, status: 200, json: async () => ({ projectStatus: { status: "OK" } }) })),
    tirion: new TirionLauncher(exec, "chatgpt", "tirion"),
    exec,
    recorder,
    fork: { nameWithOwner: REPO, url: w.origin, isFork: true, parent: "up/fork", defaultBranch: "main" },
    repoDir,
    stateDir: w.state,
    gateTimeoutMs: 0,
    pollMs: 1,
  };
  await reconcileFork(deps);
  const out = await processItem({ fileId: ITEM_ID, repo: REPO, file: FILE, strictErrors: 1 }, deps);
  ledger.close();
  return out.state;
}

export interface PlugCheck {
  ok: boolean;
  problems: string[];
}

/** Reads the ledger and the effect and session records of a finished world and reports any step that ran twice. */
export function checkWorld(dir: string, killedAt: string): PlugCheck {
  const w = worldPaths(dir);
  const problems: string[] = [];
  const lines = (p: string) => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter((l) => l.trim() !== "") : []);
  const effects = lines(join(dir, "effects.jsonl")).map((l) => JSON.parse(l) as Effect);
  const done = (k: Effect["kind"]) => effects.filter((e) => e.kind === k && e.phase === "ok").length;
  const sessions = lines(join(dir, "sessions.jsonl")).map((l) => JSON.parse(l) as { t: string; id: string });
  const starts = sessions.filter((s) => s.t === "start").length;
  const ends = sessions.filter((s) => s.t === "end").length;
  if (ends !== 1) problems.push(`Tirion sessions completed ${ends} times, expected 1`);
  // A kill while Tirion ran may repeat that one unfinished call; any later kill may not.
  if (killedAt !== "fixer.start" && starts !== 1) problems.push(`Tirion started ${starts} times after its patch commit existed`);
  for (const [kind, label] of [["push", "git push"], ["pr-create", "PR create"], ["pr-merge", "PR merge"]] as const) {
    if (done(kind) > 1) problems.push(`${label} completed ${done(kind)} times`);
  }
  if (done("pr-create") !== 1) problems.push(`PR created ${done("pr-create")} times, expected 1`);
  const ledger = new Ledger(join(w.state, "ledger.sqlite"));
  try {
    const item = ledger.list().find((l) => l.file === FILE);
    if (item?.state !== "merged") problems.push(`ledger state ${item?.state ?? "missing"}, expected merged`);
    if (item) {
      const to = ledger.history(item.id).map((h) => h.to);
      const dup = to.filter((t, i) => to.indexOf(t) !== i);
      if (dup.length > 0) problems.push(`ledger repeated transitions to ${dup.join(", ")}`);
    }
  } finally {
    ledger.close();
  }
  return { ok: problems.length === 0, problems };
}

export interface PlugRun {
  killedAt: string;
  ok: boolean;
  problems: string[];
}

/* v8 ignore start -- process orchestration: exercised by `ratchet plug-test` itself */
function runChild(cli: string, dir: string, killAt?: string): Promise<{ code: number | null; killed: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "plug-test", "--worker", dir], { stdio: ["ignore", "ignore", "inherit"] });
    let killed = false;
    const log = join(worldPaths(dir).state, "log.jsonl");
    let afterFixing = false;
    const timer = killAt
      ? setInterval(() => {
          if (killed || !existsSync(log)) return;
          for (const l of readFileSync(log, "utf8").split("\n")) {
            if (l.includes('"to":"fixing"')) afterFixing = true;
            if (afterFixing && l.includes(`"event":"${killAt}"`)) {
              killed = true;
              setTimeout(() => child.kill("SIGKILL"), Math.floor(Math.random() * 200));
              return;
            }
          }
        }, 15)
      : undefined;
    child.on("exit", (code) => {
      if (timer) clearInterval(timer);
      resolve({ code, killed });
    });
  });
}

/** Runs `count` kill-and-restart rounds at different kill points. */
export async function runPlugTest(count: number, cli: string, say: (l: string) => void = () => undefined): Promise<PlugRun[]> {
  const points = [...KILL_POINTS].sort(() => Math.random() - 0.5).slice(0, Math.min(count, KILL_POINTS.length));
  const runs: PlugRun[] = [];
  for (const point of points) {
    const w = makeWorld();
    const first = await runChild(cli, w.dir, point);
    const problems: string[] = [];
    if (!first.killed) problems.push(`kill point ${point} was not reached`);
    const second = await runChild(cli, w.dir);
    if (second.code !== 0) problems.push(`restart exited with ${second.code}`);
    problems.push(...checkWorld(w.dir, point).problems);
    const run = { killedAt: point, ok: problems.length === 0, problems };
    say(`plug-test: kill after ${point}: ${run.ok ? "pass" : `FAIL ${problems.join("; ")}`}`);
    runs.push(run);
  }
  return runs;
}
/* v8 ignore stop */
