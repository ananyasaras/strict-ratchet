import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { PROJECT_ROOT, resolveStateDir } from "../src/config.js";
import { createOmega } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { reconcileFork } from "../src/item/flow.js";
import { initFork, requeueItem, requeueMatching, requeueFixerFailed, requeueUntried, RATCHET_SCRIPT, render, requireSonarKey, runFork, UsageError, type RunOpts } from "../src/commands.js";
import { TirionLauncher } from "../src/fixer.js";
import { GhOps } from "../src/gh.js";
import { GitOps } from "../src/git.js";
import { fileId } from "../src/harvest/harvest.js";
import { processItem, detectCmds, type FlowDeps } from "../src/item/flow.js";
import { Ledger } from "../src/ledger/ledger.js";
import { RunLog } from "../src/log/runLog.js";
import { RunRecorder } from "../src/omega/runRecorder.js";
import { SonarClient } from "../src/sonar.js";
import { fakeExec, fixAndReport, FIXED, forkInfo, git, makeOrigin, ok, SRC, type FakeOpts } from "./env.js";

const gateFetch = (status: string) => async () => ({ ok: true, status: 200, json: async () => ({ projectStatus: { status } }) });
const item = { fileId: fileId("me/fork", "a.ts"), repo: "me/fork", file: "a.ts", strictErrors: 1 };

async function setup(o: FakeOpts, gate: string, clock = { now: new Date("2026-12-19T12:00:00Z") }, pkg?: Record<string, unknown>, extra?: Record<string, string>) {
  const origin = makeOrigin(pkg, extra);
  const fake = fakeExec(origin.url, o);
  const stateDir = mkdtempSync(join(tmpdir(), "flow-"));
  const git = new GitOps(fake.exec);
  const repoDir = join(stateDir, "clone");
  await git.ensureClone(`${origin.url}.git`, repoDir);
  const ledger = new Ledger();
  ledger.enqueue("me/fork", "a.ts");
  const deps: FlowDeps = {
    ledger,
    log: new RunLog(join(stateDir, "log.jsonl")),
    git,
    gh: new GhOps(fake.exec),
    sonar: new SonarClient("k", undefined, gateFetch(gate)),
    tirion: new TirionLauncher(fake.exec, "chatgpt", "tirion"),
    exec: fake.exec,
    recorder: new RunRecorder(createOmega({}).runtime),
    fork: forkInfo(origin.url),
    repoDir,
    stateDir,
    now: () => clock.now,
    sleep: async () => undefined,
    gateTimeoutMs: 0,
    pollMs: 1,
  };
  const state = () => ledger.list()[0]?.state;
  return { deps, fake, origin, clock, state, stateDir };
}

const limitThenFix = (cwd: string, call: number) =>
  call === 1
    ? { code: 1, stdout: JSON.stringify({ outcome: { status: "failed" }, error: "usage limit reached, resets at 2026-12-20T00:00:00Z" }), stderr: "" }
    : fixAndReport(cwd);

describe("per-item workflow", () => {
  it("fixes, verifies, opens a PR, passes the gate and merges", async () => {
    const s = await setup({}, "OK");
    const out = await processItem(item, s.deps);
    expect(out.stop?.kind).toBe("merged");
    expect(out.costUsd).toBe(0.5);
    expect(out.prUrl).toContain("/pull/7");
    expect(s.state()).toBe("merged");
    expect(s.fake.state.merged).toBe(true);
    const fixerEvents = readFileSync(s.deps.log.path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { event: string; providerProfile?: string }).filter((event) => event.event === "fixer.start" || event.event === "fixer.end");
    expect(fixerEvents.map((event) => event.providerProfile)).toEqual(["chatgpt", "chatgpt"]);
    const branches = execFileSync("git", ["-C", s.origin.bare, "branch", "--list", `ratchet/${item.fileId}`]).toString();
    expect(branches).toContain(item.fileId);
  });

  it("kills an orphaned fixer, resets its worktree to base, and reruns fix before resume", async () => {
    let sourceSeenByFixer = "";
    const s = await setup({ tirion: (cwd) => { sourceSeenByFixer = readFileSync(join(cwd, "a.ts"), "utf8"); return fixAndReport(cwd); } }, "OK");
    const worktree = join(s.stateDir, "worktrees", item.fileId);
    await s.deps.git.ensureWorktree(s.deps.repoDir, worktree, `ratchet/${item.fileId}`, "main");
    writeFileSync(join(worktree, "a.ts"), "export const orphanedWorkerEdit = true;\\n");
    const taskPath = join(s.stateDir, "tasks", `${item.fileId}.0.md`);
    mkdirSync(join(s.stateDir, "tasks"), { recursive: true });
    writeFileSync(`${taskPath}.pid`, JSON.stringify({ pid: 43210, taskPath }));
    const killed: { pid: number; taskPath: string }[] = [];
    s.deps.tirion = new TirionLauncher(s.fake.exec, "chatgpt", "tirion", async (pid, path) => { killed.push({ pid, taskPath: path }); });

    const result = await processItem(item, s.deps);

    expect(killed).toEqual([{ pid: 43210, taskPath }]);
    expect(sourceSeenByFixer).not.toContain("orphanedWorkerEdit");
    expect(s.fake.state.tirionCalls).toBe(1);
    expect(result.stop?.kind).toBe("merged");
    expect(readFileSync(s.deps.log.path, "utf8")).toContain('"event":"fixer.orphan_recovered"');
  });

  it("does not resume or transition an item when an orphan cannot be killed", async () => {
    const s = await setup({}, "OK");
    const taskPath = join(s.stateDir, "tasks", `${item.fileId}.0.md`);
    mkdirSync(join(s.stateDir, "tasks"), { recursive: true });
    writeFileSync(`${taskPath}.pid`, JSON.stringify({ pid: 43211, taskPath }));
    s.deps.tirion = new TirionLauncher(s.fake.exec, "chatgpt", "tirion", async () => { throw new Error("could not verify worker"); });

    await expect(processItem(item, s.deps)).rejects.toThrow("could not verify worker");

    expect(s.state()).toBe("queued");
    expect(s.fake.state.tirionCalls).toBe(0);
    expect(existsSync(s.deps.log.path)).toBe(false);
  });

  it("waits instead of parking on a Tirion environment/provider failure", async () => {
    const s = await setup({ tirion: () => ({ code: 1, stdout: "", stderr: "Read-only file system: ~/.tirion" }) }, "OK");
    const out = await processItem(item, s.deps);
    expect(out.stop).toMatchObject({ kind: "wait", code: "provider_error" });
    expect(s.state()).toBe("waiting_for_reset");
  });
  it("retries once with Sonar issues, then parks on a second gate failure", async () => {
    const s = await setup({}, "ERROR");
    const out = await processItem(item, s.deps);
    expect(out.stop).toMatchObject({ kind: "parked", reason: "gate failed twice", code: "gate_failed" });
    expect(out.costUsd).toBe(1);
    expect(s.state()).toBe("parked");
    expect(s.fake.state.tirionCalls).toBe(2);
  });

  it("retries once with the emit diff when the fix changed the JS, then merges", async () => {
    const runtime = (cwd: string) => {
      writeFileSync(join(cwd, "a.ts"), "export function f(a: number) { return a + 1; }\n");
      return ok(JSON.stringify({ outcome: { status: "ok" } }));
    };
    const s = await setup({ tirion: (cwd, call) => (call === 1 ? runtime(cwd) : (writeFileSync(join(cwd, "a.ts"), FIXED), ok(JSON.stringify({ outcome: { status: "ok" } })))) }, "OK");
    const out = await processItem(item, s.deps);
    expect(out.stop?.kind).toBe("merged");
    expect(s.fake.state.tirionCalls).toBe(2);
    const task = readFileSync(join(s.stateDir, "tasks", `${item.fileId}.1.md`), "utf8");
    expect(task).toContain("byte-identical");
    expect(task).toContain("+function f(a) { return a + 1; }");
  });

  const lintExec = (failCalls: number, seen: string[]) => (base: ReturnType<typeof fakeExec>["exec"]): ReturnType<typeof fakeExec>["exec"] => {
    let n = 0;
    return async (cmd, args, o) => {
      if (cmd === "npx" && args.includes("eslint")) {
        n += 1;
        seen.push(args.join(" "));
        return n <= failCalls ? { code: 1, stdout: "src/a.ts 7:18  error  @typescript-eslint/no-unnecessary-type-assertion", stderr: "" } : ok();
      }
      return base(cmd, args, o);
    };
  };
  const withLint = async (failCalls: number) => {
    const s = await setup({}, "OK", undefined, { name: "x", scripts: { lint: "eslint --fix ." } });
    const seen: string[] = [];
    s.deps.exec = lintExec(failCalls, seen)(s.deps.exec);
    return { s, seen };
  };

  it("sends a repo lint failure back once with the output, then merges", async () => {
    const { s, seen } = await withLint(1);
    const out = await processItem(item, s.deps);
    expect(out.stop?.kind).toBe("merged");
    expect(s.fake.state.tirionCalls).toBe(2);
    expect(seen[0]).toBe("eslint .");
    const task = readFileSync(join(s.stateDir, "tasks", `${item.fileId}.1.md`), "utf8");
    expect(task).toContain("no-unnecessary-type-assertion");
    expect(task).toContain("not with a default value or a check");
  });

  it("parks when the repo lint fails on the retry too", async () => {
    const { s } = await withLint(9);
    const out = await processItem(item, s.deps);
    expect(out.stop?.kind).toBe("parked");
    expect(out.stop?.reason).toContain("lint failed");
    expect(out.stop?.code).toBe("strict_lint_conflict");
    expect(out.stop?.reason).toContain("no-unnecessary-type-assertion");
    expect(s.fake.state.created).toBe(false);
  });

  it("does not verify after the deadline passes during the fixer, and resumes without a second fixer", async () => {
    const clock = { now: new Date("2026-12-19T12:00:00Z") };
    const deadline = clock.now.getTime() + 60_000;
    const s = await setup({ tirion: (cwd) => ((clock.now = new Date(deadline + 1000)), fixAndReport(cwd)) }, "OK", clock);
    s.deps.deadlineAt = deadline;
    let fixerTimeout: number | undefined;
    s.deps.tirion = new TirionLauncher((cmd, args, opts) => ((fixerTimeout = opts?.timeoutMs), s.fake.exec(cmd, args, opts)), "chatgpt", "tirion");

    const out = await processItem(item, s.deps);
    expect(out.stop).toMatchObject({ kind: "wait", reason: expect.stringContaining("before verification") });
    expect(fixerTimeout).toBe(120_000);
    expect(s.state()).toBe("fixing");

    s.deps.deadlineAt = undefined;
    expect((await processItem(item, s.deps)).stop?.kind).toBe("merged");
    expect(s.fake.state.tirionCalls).toBe(1);
  });

  it("limits verification to the deadline grace and defers a cut-off check instead of parking", async () => {
    const clock = { now: new Date("2026-12-19T12:00:00Z") };
    const deadline = clock.now.getTime() + 60_000;
    const s = await setup({}, "OK", clock, { name: "x", scripts: { build: "x" } });
    s.deps.deadlineAt = deadline;
    const exec = s.deps.exec;
    let limit: number | undefined;
    s.deps.exec = async (cmd, args, opts) => {
      if (cmd !== "npm") return exec(cmd, args, opts);
      limit = opts?.timeoutMs;
      clock.now = new Date(deadline + 90_000);
      return { code: 1, stdout: "", stderr: "command timed out" };
    };

    const out = await processItem(item, s.deps);
    expect(limit).toBe(150_000);
    expect(out.stop).toMatchObject({ kind: "wait", reason: expect.stringContaining("before verification finished") });
    expect(s.state()).toBe("fixing");
  });

  it("does not start the retry after the deadline", async () => {
    const clock = { now: new Date("2026-12-19T12:00:00Z") };
    const deadline = clock.now.getTime() + 60_000;
    const runtime = (cwd: string) => {
      writeFileSync(join(cwd, "a.ts"), "export function f(a: number) { return a + 1; }\n");
      return ok(JSON.stringify({ outcome: { status: "ok" } }));
    };
    const s = await setup({ tirion: (cwd, call) => (call === 1 ? runtime(cwd) : (writeFileSync(join(cwd, "a.ts"), FIXED), ok(JSON.stringify({ outcome: { status: "ok" } })))) }, "OK", clock, { name: "x", scripts: { build: "x" } });
    s.deps.deadlineAt = deadline;
    const exec = s.deps.exec;
    // The build inside verification is where the clock runs out.
    s.deps.exec = async (cmd, args, opts) => {
      if (cmd === "npm") clock.now = new Date(deadline + 1000);
      return exec(cmd, args, opts);
    };

    const out = await processItem(item, s.deps);
    expect(out.stop).toMatchObject({ kind: "wait", reason: expect.stringContaining("before the fixer") });
    expect(s.fake.state.tirionCalls).toBe(1);
    expect(s.state()).toBe("fixing");

    s.deps.deadlineAt = undefined;
    expect((await processItem(item, s.deps)).stop?.kind).toBe("merged");
    expect(s.fake.state.tirionCalls).toBe(2);
  });

  it("runs the fixer for a deferred item even after the base branch has moved", async () => {
    const s = await setup({}, "OK");
    s.deps.deadlineAt = s.clock.now.getTime();
    expect((await processItem(item, s.deps)).stop?.kind).toBe("wait");
    expect(s.fake.state.tirionCalls).toBe(0);

    const work = join(s.origin.root, "work");
    writeFileSync(join(work, "later.ts"), "export const later = 1;\n");
    git(work, "add", "later.ts");
    git(work, "commit", "-q", "-m", "later");
    git(work, "push", "-q", s.origin.bare, "main");
    await s.deps.git.ensureClone(`${s.origin.url}.git`, s.deps.repoDir);

    s.deps.deadlineAt = undefined;
    expect((await processItem(item, s.deps)).stop?.kind).toBe("merged");
    expect(s.fake.state.tirionCalls).toBe(1);
  });

  it("hands a red upstream check to a human instead of merging", async () => {
    const s = await setup({ upstream: "FAILURE" }, "OK");
    const out = await processItem(item, s.deps);
    expect(out.stop?.code).toBe("ci_red");
    expect(out.stop).toMatchObject({ kind: "human", reason: expect.stringContaining("CI red") });
    expect(s.fake.state.merged).toBe(false);
  });

  it("publishes only the target file, leaving the shared baseline alone", async () => {
    const s = await setup({}, "OK", undefined, undefined, { ".github/ratchet-baseline.json": '{"total":5}\n' });
    const out = await processItem(item, s.deps);
    expect(out.stop?.kind).toBe("merged");
    const changed = execFileSync("git", ["-C", s.origin.bare, "diff", "--name-only", "main", `ratchet/${item.fileId}`]).toString();
    expect(changed).toBe("a.ts\n");
  });

  it("parks a fix that also edits another file, without opening a PR", async () => {
    const s = await setup({ tirion: (cwd) => (writeFileSync(join(cwd, "types.ts"), "export type T = 1;\n"), fixAndReport(cwd)) }, "OK");
    const out = await processItem(item, s.deps);
    expect(out.stop).toMatchObject({ kind: "parked", reason: expect.stringContaining("changed other files: types.ts") });
    expect(s.fake.state.created).toBe(false);
  });

  /** An item whose PR exists, parked at `state`, with the verify result a finished item would carry. */
  const withPr = async (o: FakeOpts, state: "pr_for_human" | "gate_pending" | "pr_open", gate = "OK", verifyOver = {}) => {
    const s = await setup(o, gate);
    const e = s.deps.ledger.list()[0];
    if (!e) throw new Error("no entry");
    for (const to of ["fixing", "patched", "pushed", "pr_open", ...(state === "pr_open" ? [] : [state])] as const) s.deps.ledger.transition(e.id, to);
    mkdirSync(join(s.stateDir, "items"), { recursive: true });
    const verify = { ok: true, emitIdentical: true, onlyTargetFile: true, lintOk: true, ...verifyOver };
    writeFileSync(join(s.stateDir, "items", `${item.fileId}.json`), JSON.stringify({ ...item, attempt: 0, branch: "b", worktree: "w", costUsd: 0, prNumber: 7, verify }));
    return s;
  };

  it("reconcile: a PR already merged on GitHub becomes merged, with no new merge call", async () => {
    const s = await withPr({ prMerged: true }, "pr_for_human");
    const r = await reconcileFork(s.deps);
    expect(r.merged).toEqual([item.fileId]);
    expect(s.state()).toBe("merged");
  });

  it("reconcile: an open PR with all checks green, identical emit and one file is merged", async () => {
    const s = await withPr({}, "pr_for_human");
    await reconcileFork(s.deps);
    expect(s.state()).toBe("merged");
    expect(s.fake.state.merged).toBe(true);
  });

  it("reconcile: leaves a PR alone when an upstream check is red, the emit changed or the gate fails", async () => {
    for (const [o, gate, over] of [[{ upstream: "FAILURE" }, "OK", {}], [{}, "OK", { emitIdentical: false }], [{}, "ERROR", {}], [{}, "OK", { onlyTargetFile: false }]] as const) {
      const s = await withPr(o, "pr_for_human", gate, over);
      await reconcileFork(s.deps);
      expect(s.state()).toBe("pr_for_human");
      expect(s.fake.state.merged).toBe(false);
    }
  });

  it("retries once on a banned pattern with the offending line, then parks on a second hit", async () => {
    const bang = (cwd: string) => {
      writeFileSync(join(cwd, "a.ts"), "export function f(a: number) { const x = [a][0]!; return x; }\n");
      return ok(JSON.stringify({ outcome: { status: "ok" } }));
    };
    const s = await setup({ tirion: (cwd, call) => (call === 1 ? bang(cwd) : (writeFileSync(join(cwd, "a.ts"), FIXED), ok(JSON.stringify({ outcome: { status: "ok" } })))) }, "OK");
    const out = await processItem(item, s.deps);
    expect(out.stop?.kind).toBe("merged");
    const task = readFileSync(join(s.stateDir, "tasks", `${item.fileId}.1.md`), "utf8");
    expect(task).toContain("non-null !: ");
    expect(task).toContain("[a][0]!");
    expect(task).toContain("Replace non-null `!` with a type-only edit");
    // The retry still lists the original errors, although the worktree already holds the first change.
    expect(task).toMatch(/- line 1: TS7006/);
    const s2 = await setup({ tirion: (cwd) => bang(cwd) }, "OK");
    const o2 = await processItem(item, s2.deps);
    expect(o2.stop).toMatchObject({ kind: "parked", code: "banned_pattern" });
    expect(s2.fake.state.tirionCalls).toBe(2);
  });

  it("resumes after a kill: no second Tirion call, no second PR, merged once", async () => {
    const warnings: string[] = [];
    const onWarn = (w: Error & { code?: string }) => warnings.push(w.code ?? "");
    process.on("warning", onWarn);
    const s = await setup({}, "OK");
    let boom = true;
    const inner = s.deps.exec;
    s.deps.exec = async (cmd, args, o) => {
      if (boom && cmd === "gh" && args[0] === "pr" && args[1] === "create") {
        boom = false;
        await inner(cmd, args, o);
        throw new Error("killed after the PR was created");
      }
      return inner(cmd, args, o);
    };
    s.deps.gh = new GhOps(s.deps.exec);
    await expect(processItem(item, s.deps)).rejects.toThrow(/killed/);
    expect(s.state()).toBe("pr_open");
    const out = await processItem(item, s.deps);
    process.off("warning", onWarn);
    expect(out.stop?.kind).toBe("merged");
    expect(s.fake.state.tirionCalls).toBe(1);
    expect(warnings).not.toContain("OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT");
    const log = readFileSync(s.deps.log.path, "utf8");
    expect(log).toContain("fix.committed");
    expect(log).toContain("workflow.resume");
  });

  it("adopts a patch commit already on the branch instead of calling Tirion", async () => {
    const s = await setup({}, "OK");
    await s.deps.git.ensureWorktree(s.deps.repoDir, join(s.stateDir, "worktrees", item.fileId), `ratchet/${item.fileId}`, "main");
    const wt = join(s.stateDir, "worktrees", item.fileId);
    writeFileSync(join(wt, "a.ts"), FIXED);
    await s.deps.git.commitFile(wt, "a.ts", "patch");
    const out = await processItem(item, s.deps);
    expect(out.stop?.kind).toBe("merged");
    expect(s.fake.state.tirionCalls).toBe(0);
    expect(readFileSync(s.deps.log.path, "utf8")).toContain("patch commit already on the branch");
  });

  it("records merged when the PR was already merged by hand before the gate", async () => {
    const s = await setup({ prMerged: true }, "OK");
    const out = await processItem(item, s.deps);
    expect(out.stop).toMatchObject({ kind: "merged", reason: "already merged on GitHub" });
    expect(s.state()).toBe("merged");
  });

  it("reconcile finds a PR with no saved number by its branch", async () => {
    const s = await withPr({ prMerged: true, prExists: true }, "pr_for_human");
    const p = join(s.stateDir, "items", `${item.fileId}.json`);
    const c = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    delete c["prNumber"];
    writeFileSync(p, JSON.stringify(c));
    const r = await reconcileFork(s.deps);
    expect(r).toMatchObject({ merged: [item.fileId], checked: 1 });
    expect(s.state()).toBe("merged");
    const again = await reconcileFork(s.deps);
    expect(again).toMatchObject({ checked: 0, alreadyRecorded: 1 });
  });

  it("parks when the emit differs on the retry too", async () => {
    const runtime = (cwd: string) => {
      writeFileSync(join(cwd, "a.ts"), "export function f(a: number) { return a + 1; }\n");
      return ok(JSON.stringify({ outcome: { status: "ok" } }));
    };
    const s = await setup({ tirion: (cwd) => runtime(cwd) }, "OK");
    const out = await processItem(item, s.deps);
    expect(out.stop).toMatchObject({ kind: "parked" });
    expect(out.stop?.reason).toContain("transpiled JS differs");
    expect(out.stop?.code).toBe("emit_changed");
    expect(s.fake.state.tirionCalls).toBe(2);
    expect(s.fake.state.created).toBe(false);
  });

  it("keeps a missing Sonar verdict gate_pending and re-polls until 30 minutes, then hands off with gate_timeout", async () => {
    const s = await withPr({}, "gate_pending", "NONE");
    const first = await processItem(item, s.deps);
    expect(first.stop).toMatchObject({ kind: "wait", code: "gate_timeout" });
    expect(s.state()).toBe("gate_pending");
    s.clock.now = new Date(s.clock.now.getTime() + 2);
    const second = await processItem(item, s.deps);
    expect(second.stop?.kind).toBe("wait");
    expect(s.state()).toBe("gate_pending");
    s.clock.now = new Date(s.clock.now.getTime() + 30 * 60_000);
    const timedOut = await processItem(item, s.deps);
    expect(timedOut.stop).toMatchObject({ kind: "human", code: "gate_timeout", reason: expect.stringContaining("30 minutes") });
    expect(s.state()).toBe("pr_for_human");
  });
  it("hands a red CI result to a human", async () => {
    const red = await setup({ ci: "FAILURE" }, "OK");
    const out = await processItem(item, red.deps);
    expect(out.stop).toMatchObject({ kind: "human", reason: "CI red" });
    expect(red.fake.state.merged).toBe(false);
  });

  it("parks when the fixer fails or the verifier rejects the change", async () => {
    const failed = await setup({ tirion: () => ({ code: 1, stdout: "", stderr: "boom" }) }, "OK");
    expect((await processItem(item, failed.deps)).stop?.reason).toContain("fixer failed");
    expect(failed.state()).toBe("parked");
    const noop = await setup({ tirion: () => ok("{}") }, "OK");
    expect((await processItem(item, noop.deps)).stop?.reason).toContain("file still has strict errors");
    expect(noop.fake.state.created).toBe(false);
  });

  it("waits for a reported usage-limit reset, logs provider_wait, then resumes", async () => {
    const s = await setup({ tirion: limitThenFix }, "OK");
    const first = await processItem(item, s.deps);
    expect(first.stop?.kind).toBe("wait");
    expect(first.waitUntil).toBe("2026-12-20T00:00:00Z");
    expect(s.state()).toBe("waiting_for_reset");
    const again = await processItem(item, s.deps);
    expect(again.stop?.reason).toContain("waiting for reset");
    expect(s.fake.state.tirionCalls).toBe(1);
    s.clock.now = new Date("2026-12-21T00:00:00Z");
    const done = await processItem(item, s.deps);
    expect(done.stop?.kind).toBe("merged");
    expect(s.state()).toBe("merged");
  });

  it("uses a default wait when the limit reports no reset time", async () => {
    const s = await setup({ tirion: () => ({ code: 1, stdout: "", stderr: "quota exceeded" }) }, "OK");
    const out = await processItem(item, s.deps);
    expect(out.waitUntil).toBe("2026-12-19T17:00:00.000Z");
  });

  it("detects build and test scripts", () => {
    expect(detectCmds("/nonexistent")).toEqual({ build: undefined, test: undefined });
  });
});

describe("commands", () => {
  const opts = (stateDir: string, extra: Partial<RunOpts> = {}): RunOpts => ({
    repo: "me/fork",
    owner: "me",
    providerProfile: "chatgpt",
    stateDir,
    sonarOrg: "org",
    sonarProjectKey: "key",
    maxItems: 1,
    wait: false,
    ...extra,
  });

  it("renders templates and rejects placeholder keys", () => {
    expect(render("a {{X}} {{Y}}", { X: "1" })).toBe("a 1 {{Y}}");
    expect(() => requireSonarKey("<PUT KEY HERE>")).toThrow(UsageError);
    expect(() => requireSonarKey("")).toThrow(UsageError);
    expect(() => requireSonarKey("org_repo")).not.toThrow();
  });

  it("init-fork opens one PR on the fork and is idempotent", async () => {
    const origin = makeOrigin();
    const fake = fakeExec(origin.url);
    const stateDir = mkdtempSync(join(tmpdir(), "init-"));
    const log = new RunLog(join(stateDir, "l.jsonl"));
    const r = await initFork(opts(stateDir), fake.exec, log);
    expect(r).toMatchObject({ skipped: false, prUrl: expect.stringContaining("/pull/7") });
    const branches = execFileSync("git", ["-C", origin.bare, "branch"]).toString();
    expect(branches).toContain("ratchet/init-ci");
    const files = execFileSync("git", ["-C", origin.bare, "ls-tree", "-r", "--name-only", "ratchet/init-ci"]).toString();
    expect(files).toContain(".github/workflows/ratchet-ci.yml");
    expect(files).toContain("sonar-project.properties");
    await initFork(opts(stateDir), fake.exec, log, 5);
    const present = fakeExec(origin.url, { workflowPresent: true });
    expect((await initFork(opts(stateDir), present.exec, log)).skipped).toBe(true);
  });

  it("init-fork collects coverage with nyc in a mocha repo", async () => {
    const origin = makeOrigin({ name: "x", scripts: { test: "mocha test" }, devDependencies: { nyc: "1" } });
    const stateDir = mkdtempSync(join(tmpdir(), "mocha-"));
    await initFork(opts(stateDir), fakeExec(origin.url).exec, new RunLog(join(stateDir, "l.jsonl")), 1);
    const yml = execFileSync("git", ["-C", origin.bare, "show", "ratchet/init-ci:.github/workflows/ratchet-ci.yml"]).toString();
    expect(yml).toContain("run: npx --no-install nyc --reporter=lcov --reporter=text-summary --check-coverage=false npm test\n");
  });

  it("init-fork updates its own existing ratchet/init-ci branch on rerun, from a fresh clone", async () => {
    const origin = makeOrigin();
    const fake = fakeExec(origin.url);
    const first = mkdtempSync(join(tmpdir(), "re1-"));
    await initFork(opts(first), fake.exec, new RunLog(join(first, "l.jsonl")), 5);
    const sha = () => execFileSync("git", ["-C", origin.bare, "rev-parse", "ratchet/init-ci"]).toString().trim();
    const before = sha();
    // A different state dir has no local branch, so its commit diverges from the remote one.
    const second = mkdtempSync(join(tmpdir(), "re2-"));
    const r = await initFork(opts(second), fake.exec, new RunLog(join(second, "l.jsonl")));
    expect(r.skipped).toBe(false);
    expect(sha()).not.toBe(before);
    const baseline = execFileSync("git", ["-C", origin.bare, "show", "ratchet/init-ci:.github/ratchet-baseline.json"]).toString();
    expect(JSON.parse(baseline)).toEqual({ total: 3 });
    const main = execFileSync("git", ["-C", origin.bare, "rev-list", "--count", "main"]).toString().trim();
    expect(main).toBe("1");
  });

  it("the ratchet script counts strict-only errors, skips .github/, and the count mode matches the CI mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "script-"));
    mkdirSync(join(dir, ".github"));
    writeFileSync(join(dir, "package.json"), "{}");
    symlinkSync(join(PROJECT_ROOT, "node_modules"), join(dir, "node_modules"));
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "es2020", module: "commonjs", noEmit: true }, include: ["**/*.ts"] }));
    writeFileSync(join(dir, "a.ts"), SRC);
    writeFileSync(join(dir, ".github", "b.ts"), SRC);
    const run = (pre = "") => execFileSync("bash", ["-c", `${pre}\n${RATCHET_SCRIPT}`], { cwd: dir }).toString();
    expect(run("RATCHET_COUNT_ONLY=1").trim()).toBe("1");
    writeFileSync(join(dir, ".github", "ratchet-baseline.json"), JSON.stringify({ total: 1 }));
    expect(run()).toBe("strict-only errors: 1 (baseline 1)\n");
    writeFileSync(join(dir, ".github", "ratchet-baseline.json"), JSON.stringify({ total: 0 }));
    expect(() => run()).toThrow();
  });

  it("merges multiple outstanding item PRs without conflicts and still rejects a regression", () => {
    const origin = makeOrigin({}, {
      ".github/ratchet-baseline.json": '{"total":2}\n',
      "b.ts": "export function g(b) { return b; }\n",
    });
    const work = join(origin.root, "work");
    symlinkSync(join(PROJECT_ROOT, "node_modules"), join(work, "node_modules"));
    git(work, "switch", "-c", "ratchet/a");
    writeFileSync(join(work, "a.ts"), FIXED);
    git(work, "add", "a.ts");
    git(work, "commit", "-q", "-m", "item a");

    git(work, "switch", "main");
    git(work, "switch", "-c", "ratchet/b");
    writeFileSync(join(work, "b.ts"), "export function g(b: number) { return b; }\n");
    git(work, "add", "b.ts");
    git(work, "commit", "-q", "-m", "item b");

    git(work, "switch", "main");
    git(work, "merge", "--no-ff", "--no-edit", "ratchet/a");
    git(work, "merge", "--no-ff", "--no-edit", "ratchet/b");
    const run = () => execFileSync("bash", ["-c", RATCHET_SCRIPT], { cwd: work }).toString();
    expect(run()).toBe("strict-only errors: 0 (baseline 1)\n");
    // Reintroducing an error is still under the seed of 2, but above the parent's count of 0.
    writeFileSync(join(work, "a.ts"), SRC);
    git(work, "commit", "-q", "-am", "regression");
    expect(run).toThrow();
  });

  it("requeues only parked files whose reason is a plain fixer failure", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ff-"));
    mkdirSync(join(stateDir, "items"), { recursive: true });
    const ledger = new Ledger(join(stateDir, "ledger.sqlite"));
    const reasons: Record<string, string> = { "fail.ts": "fixer failed: exit 1", "lint.ts": "verify failed: lint failed", "emit.ts": "verify failed: transpiled JS differs", "left.ts": "verify failed: file still has strict errors" };
    for (const [f, reason] of Object.entries(reasons)) {
      const e = ledger.enqueue("me/fork", f);
      ledger.transition(e.id, "parked");
      writeFileSync(join(stateDir, "items", `${fileId("me/fork", f)}.json`), JSON.stringify({ repo: "me/fork", file: f, branch: "b", stop: { kind: "parked", reason } }));
    }
    ledger.close();
    const files = await requeueFixerFailed({ stateDir }, async () => ok(), new RunLog(join(stateDir, "out.jsonl")));
    expect(files).toEqual(["fail.ts"]);
    const after = new Ledger(join(stateDir, "ledger.sqlite"));
    expect(after.list("queued").map((e) => e.file)).toEqual(["fail.ts"]);
    after.close();
  });

  it("requeues only parked files the fixer never started on", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "untried-"));
    const logs = join(stateDir, "logs");
    mkdirSync(logs, { recursive: true });
    const ledger = new Ledger(join(stateDir, "ledger.sqlite"));
    for (const f of ["never.ts", "tried.ts"]) {
      const e = ledger.enqueue("me/fork", f);
      ledger.transition(e.id, "parked");
    }
    ledger.close();
    writeFileSync(join(logs, "a.jsonl"), `${JSON.stringify({ event: "fixer.start", fileId: fileId("me/fork", "tried.ts"), ts: "2026-12-20T00:00:00Z" })}\nnot json\n`);
    const files = await requeueUntried({ stateDir, logDirs: [logs, join(stateDir, "missing")] }, async () => ok(), new RunLog(join(stateDir, "out.jsonl")));
    expect(files).toEqual(["never.ts"]);
    const after = new Ledger(join(stateDir, "ledger.sqlite"));
    expect(after.list().map((e) => [e.file, e.state])).toEqual([["never.ts", "queued"], ["tried.ts", "parked"]]);
    after.close();
  });

  it("renders the same script into the workflow, with no linted JS added", async () => {
    const origin = makeOrigin();
    const stateDir = mkdtempSync(join(tmpdir(), "yml-"));
    await initFork(opts(stateDir), fakeExec(origin.url).exec, new RunLog(join(stateDir, "l.jsonl")), 5);
    const files = execFileSync("git", ["-C", origin.bare, "ls-tree", "-r", "--name-only", "ratchet/init-ci"]).toString();
    expect(files).not.toMatch(/\.mjs|\.cjs/);
    const yml = execFileSync("git", ["-C", origin.bare, "show", "ratchet/init-ci:.github/workflows/ratchet-ci.yml"]).toString();
    expect(yml).toContain(RATCHET_SCRIPT.split("\n").join("\n          "));
  });

  it("init-fork is idempotent from another cwd, over stale worktree dirs and branches", async () => {
    const origin = makeOrigin();
    const fake = fakeExec(origin.url);
    const stateDir = mkdtempSync(join(tmpdir(), "cwd-"));
    const log = new RunLog(join(stateDir, "l.jsonl"));
    const other = mkdtempSync(join(tmpdir(), "elsewhere-"));
    const before = process.cwd();
    process.chdir(other);
    try {
      await initFork(opts(stateDir), fake.exec, log);
      // Simulate a failed earlier run: worktree dir lost its registration, a leftover plain directory remains.
      const clone = join(stateDir, "clones", "me__fork");
      const wt = join(stateDir, "worktrees", "init-ci");
      execFileSync("git", ["-C", clone, "worktree", "remove", "--force", wt]);
      mkdirSync(wt, { recursive: true });
      writeFileSync(join(wt, "junk"), "x");
      const r = await initFork(opts(stateDir), fake.exec, log);
      expect(r.skipped).toBe(false);
      expect(existsSync(join(wt, "junk"))).toBe(false);
      expect(existsSync(join(wt, ".github/workflows/ratchet-ci.yml"))).toBe(true);
      expect(existsSync(join(other, "worktrees"))).toBe(false);
    } finally {
      process.chdir(before);
    }
  });

  it("rejects a relative state dir and resolves state paths from the project root", async () => {
    const origin = makeOrigin();
    const fake = fakeExec(origin.url);
    await expect(initFork(opts("runs/state"), fake.exec, new RunLog(join(tmpdir(), "x-l.jsonl")))).rejects.toThrow(/absolute/);
    await expect(runFork(opts("runs/state"), { exec: fake.exec })).rejects.toThrow(/absolute/);
    expect(resolveStateDir("runs/state", "/p")).toBe("/p/runs/state");
    expect(isAbsolute(resolveStateDir())).toBe(true);
    expect(resolveStateDir()).toBe(join(PROJECT_ROOT, "runs", "state"));
    const g = new GitOps(fake.exec);
    await expect(g.ensureWorktree("rel", "/abs", "b", "main")).rejects.toThrow(/absolute/);
    await expect(g.ensureWorktree("/a/b", "/a", "b", "main")).rejects.toThrow(/contains the clone/);
  });

  it("requeue resets a parked item, removes only its worktree and logs it", async () => {
    const origin = makeOrigin();
    const fake = fakeExec(origin.url);
    const stateDir = mkdtempSync(join(tmpdir(), "rq-"));
    const log = new RunLog(join(stateDir, "l.jsonl"));
    const it0 = { fileId: fileId("me/fork", "a.ts"), repo: "me/fork", file: "a.ts", strictErrors: 1 };
    const g = new GitOps(fake.exec);
    const clone = join(stateDir, "clones", "me__fork");
    await g.ensureClone(`${origin.url}.git`, clone);
    const ledger = new Ledger(join(stateDir, "ledger.sqlite"));
    const e = ledger.enqueue("me/fork", "a.ts");
    ledger.transition(e.id, "parked");
    ledger.close();
    const wt = join(stateDir, "worktrees", it0.fileId);
    await g.ensureWorktree(clone, wt, `ratchet/${it0.fileId}`, "main");
    mkdirSync(join(stateDir, "items"), { recursive: true });
    writeFileSync(join(stateDir, "items", `${it0.fileId}.json`), JSON.stringify({ ...it0, branch: `ratchet/${it0.fileId}` }));
    const keep = join(stateDir, "worktrees", "init-ci");
    mkdirSync(keep, { recursive: true });
    const r = await requeueItem({ fileId: it0.fileId, stateDir }, fake.exec, log);
    expect(r).toEqual({ file: "a.ts", removedWorktree: true });
    expect(existsSync(wt)).toBe(false);
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(join(stateDir, "items", `${it0.fileId}.json`))).toBe(false);
    const l2 = new Ledger(join(stateDir, "ledger.sqlite"));
    expect(l2.list()[0]?.state).toBe("queued");
    l2.close();
    expect(readFileSync(join(stateDir, "l.jsonl"), "utf8")).toContain("item.requeued");
    await expect(requeueItem({ fileId: it0.fileId, stateDir }, fake.exec, log)).rejects.toThrow(/no saved item/);
    await expect(requeueItem({ fileId: "../x", stateDir }, fake.exec, log)).rejects.toThrow(/not a file id/);
    await expect(requeueItem({ fileId: it0.fileId, stateDir: "rel" }, fake.exec, log)).rejects.toThrow(/absolute/);
  });

  it("bulk requeues only parked items with matching fixer.end detail after the cutoff", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "rq-match-"));
    const since = new Date("2026-12-20T16:55:00Z");
    const good = { repo: "me/fork", file: "bad.ts", id: fileId("me/fork", "bad.ts") };
    const keep = { repo: "me/fork", file: "real.ts", id: fileId("me/fork", "real.ts") };
    const ledger = new Ledger(join(stateDir, "ledger.sqlite"));
    for (const item0 of [good, keep]) { const e = ledger.enqueue(item0.repo, item0.file); ledger.transition(e.id, "parked"); }
    ledger.close();
    mkdirSync(join(stateDir, "items"), { recursive: true });
    for (const item0 of [good, keep]) writeFileSync(join(stateDir, "items", `${item0.id}.json`), JSON.stringify({ repo: item0.repo, file: item0.file, branch: `ratchet/${item0.id}` }));
    const logs = join(stateDir, "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "n.jsonl"), [
      { event: "fixer.end", ts: "2026-12-20T16:56:00Z", fileId: good.id, detail: "Read-only file system" },
      { event: "fixer.end", ts: "2026-12-20T16:54:00Z", fileId: keep.id, detail: "Read-only file system" },
      { event: "fixer.end", ts: "2026-12-20T17:00:00Z", fileId: keep.id, detail: "genuine strict type failure" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    const files = await requeueMatching({ match: "Read-only file system", since, stateDir, logDirs: [logs] }, async () => ok(), new RunLog(join(stateDir, "out.jsonl")));
    expect(files).toEqual([good.file]);
    const after = new Ledger(join(stateDir, "ledger.sqlite"));
    expect(after.list().map((e) => e.state)).toEqual(["queued", "parked"]);
    after.close();
  });
  it("refuses a non-fork or a foreign owner", async () => {
    const origin = makeOrigin();
    const fake = fakeExec(origin.url);
    const stateDir = mkdtempSync(join(tmpdir(), "own-"));
    await expect(initFork(opts(stateDir, { owner: "someone-else" }), fake.exec, new RunLog(join(stateDir, "l")))).rejects.toThrow(/not owned/);
    const notFork: typeof fake.exec = async (cmd, args, o) =>
      cmd === "gh" && args[0] === "repo" ? ok(JSON.stringify({ nameWithOwner: "me/fork", url: "u", isFork: false })) : fake.exec(cmd, args, o);
    await expect(initFork(opts(stateDir), notFork, new RunLog(join(stateDir, "l")))).rejects.toThrow(/not a fork/);
  });

  it("stops at the deadline after the in-flight item and leaves gate_pending without re-polling", async () => {
    const origin = makeOrigin({ name: "x" }, { "b.ts": SRC });
    const stateDir = mkdtempSync(join(tmpdir(), "budget-"));
    const clock = { now: new Date("2026-12-19T12:00:00Z") };
    const deadlineAt = clock.now.getTime() + 1_000;
    let gatePolls = 0;
    const fake = fakeExec(origin.url);
    const report = await runFork(opts(stateDir, { deadlineAt }), {
      exec: async (cmd, args, o) => {
        if (cmd === "gh" && args[0] === "pr" && args[1] === "create") clock.now = new Date(deadlineAt);
        return fake.exec(cmd, args, o);
      },
      classifier: { classify: async () => "park" },
      sonar: new SonarClient("key", undefined, async () => {
        gatePolls += 1;
        return { ok: true, status: 200, json: async () => ({ projectStatus: { status: "OK" } }) };
      }),
      tirion: new TirionLauncher(fake.exec, "chatgpt", "tirion"),
      now: () => clock.now,
      sleep: async () => undefined,
      gateTimeoutMs: 0,
      pollMs: 1,
    });
    expect(report.items).toHaveLength(1);
    expect(report.items[0]?.file).toBe("a.ts");
    expect(report.items[0]?.outcome.state).toBe("gate_pending");
    expect(gatePolls).toBe(0);
    const ledger = new Ledger(join(stateDir, "ledger.sqlite"));
    expect(ledger.list().map((entry) => entry.state)).toEqual(["gate_pending", "queued"]);
    ledger.close();
  });
  it("run: harvest, triage, fix, PR, gate and merge one item", async () => {
    const origin = makeOrigin();
    const fake = fakeExec(origin.url);
    const stateDir = mkdtempSync(join(tmpdir(), "run-"));
    const report = await runFork(opts(stateDir), {
      exec: fake.exec,
      classifier: { classify: async () => "park" },
      sonar: new SonarClient("key", undefined, gateFetch("OK")),
      tirion: new TirionLauncher(fake.exec, "chatgpt", "tirion"),
      sleep: async () => undefined,
      gateTimeoutMs: 0,
      pollMs: 1,
    });
    expect(report.items).toHaveLength(1);
    expect(report.items[0]?.file).toBe("a.ts");
    expect(report.items[0]?.outcome.stop?.kind).toBe("merged");
    expect(fake.state.merged).toBe(true);
    const again = await runFork(opts(stateDir), { exec: fake.exec, classifier: { classify: async () => "park" }, sonar: new SonarClient("key", undefined, gateFetch("OK")), tirion: new TirionLauncher(fake.exec, "chatgpt", "tirion") });
    expect(again.items).toEqual([]);
  });

  it("run --wait sleeps until the reset and retries", async () => {
    const origin = makeOrigin();
    const fake = fakeExec(origin.url, { tirion: limitThenFix });
    const stateDir = mkdtempSync(join(tmpdir(), "wait-"));
    const clock = { now: new Date("2026-12-19T12:00:00Z") };
    let slept = 0;
    const report = await runFork(opts(stateDir, { wait: true }), {
      exec: fake.exec,
      classifier: { classify: async () => "park" },
      sonar: new SonarClient("key", undefined, gateFetch("OK")),
      tirion: new TirionLauncher(fake.exec, "chatgpt", "tirion"),
      now: () => clock.now,
      sleep: async (ms) => {
        slept = ms;
        clock.now = new Date("2026-12-21T00:00:00Z");
      },
      gateTimeoutMs: 0,
      pollMs: 1,
    });
    expect(slept).toBe(12 * 3600_000);
    expect(report.items[0]?.outcome.stop?.kind).toBe("merged");
  });
});
