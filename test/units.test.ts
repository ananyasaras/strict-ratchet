import { reasonCounts } from "../src/commands.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { PROJECT_ROOT } from "../src/config.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { realExec, type Exec } from "../src/exec.js";
import { BANNED, buildTask, parseCost, CHECK_CMD, CHECK_SCRIPT, inTirionSession, installCheck, NESTED_TIRION_MESSAGE, parseTirionResult, preflightTirion, tirionArgs, TirionLauncher, TIRION_SESSION_MARKERS, writeTask } from "../src/fixer.js";
import { detectLint } from "../src/item/flow.js";
import { GhError, GhOps } from "../src/gh.js";
import { GitError, GitOps } from "../src/git.js";
import { decideMerge } from "../src/merger.js";
import { SonarClient, type FetchJson } from "../src/sonar.js";
import { countAssertions, emit, normalizeJs, sameEmit, scanBanned, snapshot, unifiedDiff, verify } from "../src/verify.js";
import { FIXED, git, makeOrigin, ok, SRC } from "./env.js";

const tmp = () => mkdtempSync(join(tmpdir(), "u-"));

describe("exec", () => {
  it("reports success, failure and a missing binary without throwing", async () => {
    expect((await realExec("node", ["-e", "console.log(1)"])).stdout.trim()).toBe("1");
    expect((await realExec("node", ["-e", "process.exit(3)"])).code).toBe(3);
    expect((await realExec("definitely-not-a-binary", [])).code).toBe(1);
  });
});

describe("merger", () => {
  const good = { gate: "OK", ci: "green", emitIdentical: true, onlyTargetFile: true, risky: false } as const;
  it("merges only when everything holds", () => {
    expect(decideMerge(good)).toEqual({ merge: true, reasons: [] });
    expect(decideMerge({ ...good, gate: "ERROR" }).reasons).toEqual(["SonarQube gate ERROR"]);
    expect(decideMerge({ ...good, ci: "red" }).merge).toBe(false);
    expect(decideMerge({ ...good, emitIdentical: false }).merge).toBe(false);
    expect(decideMerge({ ...good, onlyTargetFile: false }).merge).toBe(false);
    expect(decideMerge({ ...good, risky: true }).merge).toBe(false);
  });
});

describe("sonar", () => {
  const reply = (body: unknown, okFlag = true): FetchJson => async () => ({ ok: okFlag, status: okFlag ? 200 : 404, json: async () => body });
  it("reads the PR gate", async () => {
    expect(await new SonarClient("k", undefined, reply({ projectStatus: { status: "OK" } })).prGate(1)).toBe("OK");
    expect(await new SonarClient("k", undefined, reply({ projectStatus: { status: "ERROR" } })).prGate(1)).toBe("ERROR");
    expect(await new SonarClient("k", undefined, reply({}, false)).prGate(1)).toBe("NONE");
  });
  it("sends the token as basic auth and maps issues", async () => {
    let seen: Record<string, string> = {};
    const f: FetchJson = async (_u, h) => {
      seen = h;
      return { ok: true, status: 200, json: async () => ({ issues: [{ component: "k:src/a.ts", line: 3, message: "m", rule: "r" }, {}] }) };
    };
    const issues = await new SonarClient("k", "tok", f).newIssues(4);
    expect(seen["authorization"]).toMatch(/^Basic /);
    expect(issues[0]).toEqual({ file: "src/a.ts", line: 3, message: "m", rule: "r" });
    expect(issues).toHaveLength(2);
    expect(await new SonarClient("k", undefined, reply({}, false)).newIssues(4)).toEqual([]);
  });
  it("polls until a verdict or the timeout", async () => {
    const answers = [{}, {}, { projectStatus: { status: "OK" } }];
    let i = 0;
    const f: FetchJson = async () => ({ ok: true, status: 200, json: async () => answers[Math.min(i++, 2)] });
    const c = new SonarClient("k", undefined, f);
    expect(await c.waitForGate(1, { timeoutMs: 100, intervalMs: 1, sleep: async () => undefined })).toBe("OK");
    const never = new SonarClient("k", undefined, reply({}));
    expect(await never.waitForGate(1, { timeoutMs: 2, intervalMs: 1, sleep: async () => undefined })).toBe("NONE");
    expect(await never.waitForGate(1, { timeoutMs: 1, intervalMs: 1 })).toBe("NONE");
    let polls = 0;
    let canPoll = true;
    const budgeted = new SonarClient("k", undefined, async () => {
      polls += 1;
      return { ok: true, status: 200, json: async () => ({}) };
    });
    expect(await budgeted.waitForGate(1, { timeoutMs: 10, intervalMs: 1, shouldPoll: () => canPoll, sleep: async () => { canPoll = false; } })).toBe("NONE");
    expect(polls).toBe(1);
  });
});

describe("gh", () => {
  const canned = (...results: { code: number; stdout: string }[]): Exec => {
    let i = 0;
    return async () => ({ stderr: "bad", ...(results[Math.min(i++, results.length - 1)] ?? { code: 1, stdout: "" }) });
  };
  it("parses repo info, including a fork without parent data", async () => {
    const gh = new GhOps(canned({ code: 0, stdout: JSON.stringify({ nameWithOwner: "a/b", url: "u", isFork: false }) }));
    expect(await gh.repoInfo("a/b")).toEqual({ nameWithOwner: "a/b", url: "u", isFork: false, parent: undefined, defaultBranch: "" });
  });
  it("reports the fork's real default branch, never assuming main", async () => {
    const gh = new GhOps(canned({ code: 0, stdout: JSON.stringify({ nameWithOwner: "a/b", url: "u", isFork: true, defaultBranchRef: { name: "master" } }) }));
    expect((await gh.repoInfo("a/b")).defaultBranch).toBe("master");
  });
  it("throws GhError on failure", async () => {
    await expect(new GhOps(canned({ code: 1, stdout: "" })).repoInfo("a/b")).rejects.toThrow(GhError);
  });
  it("returns an existing PR instead of creating one", async () => {
    const pr = { number: 1, url: "u", state: "OPEN" };
    const r = await new GhOps(canned({ code: 0, stdout: JSON.stringify([pr]) })).ensurePr("a/b", "br", "main", "t", "b");
    expect(r).toEqual({ pr, created: false });
  });
  it("fails when a created PR cannot be found", async () => {
    await expect(new GhOps(canned({ code: 0, stdout: "[]" })).ensurePr("a/b", "br", "main", "t", "b")).rejects.toThrow(/not found/);
  });
  const rollup = (checks: unknown[]) => new GhOps(canned({ code: 0, stdout: JSON.stringify({ statusCheckRollup: checks }) }));
  it("summarises CI over all checks: upstream, ratchet-ci and SonarQube", async () => {
    const r = "ratchet-ci";
    expect(await rollup([]).ciState("a/b", 1)).toBe("pending");
    expect(await rollup([{ name: "Build", status: "COMPLETED", conclusion: "SUCCESS" }]).ciState("a/b", 1)).toBe("green");
    expect(await rollup([{ name: r, status: "COMPLETED", conclusion: "SUCCESS" }, { name: r, status: "COMPLETED", conclusion: "SKIPPED" }]).ciState("a/b", 1)).toBe("green");
    expect(await rollup([{ name: r, status: "COMPLETED", conclusion: "SUCCESS" }, { name: "Build", status: "COMPLETED", conclusion: "FAILURE" }]).ciState("a/b", 1)).toBe("red");
    expect(await rollup([{ name: r, status: "COMPLETED", conclusion: "SUCCESS" }, { name: "CI/validate", status: "IN_PROGRESS" }]).ciState("a/b", 1)).toBe("pending");
    expect(await rollup([{ name: r, status: "COMPLETED", conclusion: "SUCCESS" }, { name: "SonarQube", state: "FAILURE" }]).ciState("a/b", 1)).toBe("red");
    expect(await rollup([{ workflowName: r, status: "COMPLETED", conclusion: "SUCCESS" }]).ciState("a/b", 1)).toBe("green");
    expect(await rollup([{ name: r, status: "IN_PROGRESS" }]).ciState("a/b", 1)).toBe("pending");
    expect(await rollup([{ name: r, status: "COMPLETED", conclusion: "FAILURE" }]).ciState("a/b", 1)).toBe("red");
    expect(await rollup([{ name: r, state: "SUCCESS" }]).ciState("a/b", 1)).toBe("green");
    expect(await rollup([{ name: r, state: "PENDING" }]).ciState("a/b", 1)).toBe("pending");
    expect(await new GhOps(canned({ code: 0, stdout: "{}" })).ciState("a/b", 1)).toBe("pending");
  });
  it("merges only open PRs", async () => {
    expect(await new GhOps(canned({ code: 0, stdout: '{"state":"MERGED"}' })).merge("a/b", 1)).toBe(false);
    expect(await new GhOps(canned({ code: 0, stdout: '{"state":"OPEN"}' }, { code: 0, stdout: "" })).merge("a/b", 1)).toBe(true);
  });
});

describe("git", () => {
  it("clones, makes worktrees, commits and pushes without forcing", async () => {
    const o = makeOrigin();
    const g = new GitOps(realExec);
    const repo = join(tmp(), "clone");
    await g.ensureClone(`${o.url}.git`, repo);
    await g.ensureClone(`${o.url}.git`, repo);
    mkdirSync(join(repo, "node_modules"));
    expect(await g.defaultBranchTip(repo, "main")).toMatch(/^[0-9a-f]{40}$/);
    const wt = join(tmp(), "wt");
    await g.ensureWorktree(repo, wt, "ratchet/x", "main");
    await g.ensureWorktree(repo, wt, "ratchet/x", "main");
    const wt2 = join(tmp(), "wt2");
    git(repo, "worktree", "remove", "--force", wt);
    await g.ensureWorktree(repo, wt2, "ratchet/x", "main");
    expect(await g.show(wt2, "origin/main", "a.ts")).toBe(SRC);
    expect(await g.changedFiles(wt2)).toEqual([]);
    expect(await g.commitFile(wt2, "a.ts", "m")).toBe(false);
    writeFileSync(join(wt2, "a.ts"), FIXED);
    expect(await g.changedFiles(wt2)).toEqual(["a.ts"]);
    expect(await g.diff(wt2)).toContain("+export function f(a: number)");
    expect(await g.commitFile(wt2, ["a.ts"], "fix")).toBe(true);
    expect(await g.changedFiles(wt2, "origin/main")).toEqual(["a.ts"]);
    expect(await g.remoteSha(wt2, "ratchet/x")).toBeUndefined();
    expect(await g.push(wt2, "ratchet/x")).toBe(true);
    expect(await g.push(wt2, "ratchet/x")).toBe(false);
    expect(await g.remoteSha(wt2, "ratchet/x")).toBe(await g.headSha(wt2));
  });
  it("raises GitError on failure", async () => {
    const g = new GitOps(realExec);
    await expect(g.headSha(tmp())).rejects.toThrow(GitError);
    await expect(g.ensureClone("/nonexistent/repo.git", join(tmp(), "c"))).rejects.toThrow(GitError);
  });
});

describe("fixer", () => {
  it("builds a task with errors, reproduce command, constraints and Sonar issues", () => {
    const t = buildTask({
      file: "src/a.ts",
      diags: [{ file: "src/a.ts", line: 4, code: 7006, message: "implicit any" }],
      reproduceCommand: "npx tsc",
      sonarIssues: [{ file: "src/a.ts", line: undefined, message: "smell", rule: "ts:S1" }],
    });
    expect(t).toContain("- line 4: TS7006 implicit any");
    expect(t).toContain("npx tsc");
    for (const b of BANNED) expect(t).toContain(b);
    expect(t).toContain("src/a.ts:? [ts:S1] smell");
    expect(buildTask({ file: "a.ts", diags: [], reproduceCommand: "x", sonarIssues: [] })).not.toContain("SonarQube");
  });
  it("writes the task file", () => {
    const p = join(tmp(), "deep", "t.md");
    writeTask(p, "hi");
    expect(readFileSync(p, "utf8")).toBe("hi");
  });
  it("launches headless with the exact flags and never allows network", async () => {
    const args = tirionArgs("/t/task.md", "/w", "chatgpt");
    expect(args).toEqual(["-p", "@/t/task.md", "--cd", "/w", "--access", "workspace", "--prompt-permission-mode", "fail-on-ask", "--format", "result-json", "--timeout", "900", "--no-memory-auto-save", "--build-provider-profile", "chatgpt", "--build-base-model", "gpt-6-luna", "--reasoning-effort", "high"]);
    expect(args.join(" ")).not.toContain("allow-network");
    let seen: { cmd: string; args: string[]; cwd: string | undefined } | undefined;
    const exec: Exec = async (cmd, a, o) => {
      seen = { cmd, args: a, cwd: o?.cwd };
      return ok(JSON.stringify({ outcome: { status: "ok" }, usage: { nested: { total_cost: 1.25 } } }));
    };
    const r = await new TirionLauncher(exec, "chatgpt", "tirion").run("/t/task.md", "/w");
    expect(seen).toEqual({ cmd: "tirion", args, cwd: "/w" });
    expect(r).toMatchObject({ status: "ok", costUsd: 1.25 });
  });
  it("classifies results", () => {
    expect(parseTirionResult(0, "not json", "").status).toBe("ok");
    expect(parseTirionResult(1, JSON.stringify({ error: "boom" }), "")).toMatchObject({ status: "failed", detail: expect.stringContaining("error: boom") });
    expect(parseTirionResult(1, "", "").detail).toBe("exit 1");
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
    const f = parseTirionResult(1, JSON.stringify({ outcome: { status: "failed" }, usage: { cost_usd: 1 }, error: lines }), `${lines}\nREAL CAUSE`);
    expect(f.detail).toContain("exit 1");
    expect(f.detail).toContain("outcome: failed");
    expect(f.detail).toContain("cost_usd");
    expect(f.detail).toContain("REAL CAUSE");
    expect(f.detail).not.toContain("line 0\n");
    expect(parseTirionResult(75, "", "unreachable").status).toBe("connection_lost");
    expect(parseTirionResult(0, JSON.stringify({ outcome: { status: "failed" } }), "").status).toBe("failed");
    const limit = parseTirionResult(1, JSON.stringify({ error: "usage limit reached, resets at 2026-12-20T05:00:00Z" }), "");
    expect(limit).toMatchObject({ status: "usage_limit", resetAt: "2026-12-20T05:00:00Z" });
    expect(parseTirionResult(1, JSON.stringify({ error: "rate limit", reset_at: "X" }), "").resetAt).toBe("X");
    expect(parseTirionResult(1, "", "quota exceeded")).toMatchObject({ status: "usage_limit", resetAt: undefined });
    for (const detail of ["Read-only file system", "sandbox denied", "authentication required", "unknown model", "connection refused"]) {
      expect(parseTirionResult(1, JSON.stringify({ error: detail }), "").status).toBe("environment_error");
    }
    expect(parseTirionResult(1, JSON.stringify({ error: "ordinary edit failure" }), "").status).toBe("failed");
  });
});

describe("fixer task and retry", () => {
  it("gives Tirion a per-file check, tells it other files' errors are expected", () => {
    const t = buildTask({ file: "a.ts", diags: [], reproduceCommand: CHECK_CMD });
    expect(t).toContain("sh .ratchet-check.sh");
    expect(t).toContain("Run the check exactly as written");
    expect(t).not.toContain("If the check command itself is refused, run");
    expect(t).toContain("If the exact check command is denied, stop and report the denial");
    expect(t).toContain("OTHER files: they are expected");
    expect(t).toContain("no pipes");
  });
  it("requires and routes a provider profile for fixer and preflight calls", async () => {
    expect(() => tirionArgs("/task", "/worktree", "")).toThrow(/Provider profile is required/);
    const calls: { args: string[]; cwd?: string }[] = [];
    const exec: Exec = async (_cmd, args, options) => {
      calls.push({ args, cwd: options?.cwd });
      return { code: 0, stdout: "{}", stderr: "" };
    };
    const launcher = new TirionLauncher(exec, "chatgpt", "tirion");
    await launcher.preflight();
    const preflightArgs = calls[0]?.args ?? [];
    expect(preflightArgs).toEqual([
      "-p", expect.stringMatching(/^@.*preflight\.md$/),
      "--cd", expect.stringContaining("ratchet-preflight-"),
      "--access", "workspace",
      "--prompt-permission-mode", "fail-on-ask",
      "--format", "result-json",
      "--timeout", "900",
      "--no-memory-auto-save",
      "--build-provider-profile", "chatgpt",
      "--build-base-model", "gpt-6-luna",
      "--reasoning-effort", "high",
    ]);
    expect(calls[0]?.cwd).toBe(preflightArgs[3]);
    expect(preflightArgs).not.toContain("claude-sonnet-5-5");
    expect(() => new TirionLauncher(exec, "", "tirion")).toThrow(/Provider profile is required/);
  });
  it("writes a worker PID before execution and removes it after the child returns", async () => {
    const dir = tmp();
    const taskPath = join(dir, "task.md");
    const worktree = join(dir, "worktree");
    mkdirSync(worktree, { recursive: true });
    let recorded = "";
    const exec: Exec = async (_cmd, _args, options) => {
      options?.onSpawn?.(12345);
      recorded = readFileSync(`${taskPath}.pid`, "utf8");
      expect(options?.detached).toBe(true);
      return { code: 0, stdout: "{}", stderr: "" };
    };
    await new TirionLauncher(exec, "chatgpt", "tirion").run(taskPath, worktree);
    expect(recorded).toBe(JSON.stringify({ pid: 12345, taskPath }));
    expect(existsSync(`${taskPath}.pid`)).toBe(false);
  });
  it("reports the models the usage JSON names, to confirm the pin", () => {
    const out = JSON.stringify({ usage: { requests: [{ requested_model: "claude-sonnet-5-5", served_model: "claude-sonnet-5-5" }] } });
    expect(parseTirionResult(0, out, "").models).toEqual(["claude-sonnet-5-5"]);
  });
  it("counts parked and human items by reason code", () => {
    const o = (kind: "parked" | "human" | "merged", code?: "emit_changed" | "gate_failed") => ({ fileId: "x", file: "a", outcome: { state: undefined, stop: { kind, reason: "r", ...(code ? { code } : {}) }, costUsd: 0, prUrl: undefined, waitUntil: undefined } });
    expect(reasonCounts([o("parked", "emit_changed"), o("human", "gate_failed"), o("parked", "emit_changed"), o("merged")])).toEqual({ emit_changed: 2, gate_failed: 1 });
  });
  it("extracts the session id and usage_usd cost", () => {
    const r = parseTirionResult(1, JSON.stringify({ outcome: { status: "failed" }, usage: { usage_usd: 0.42 } }), "tirion: session sess_ab12cd");
    expect(r).toMatchObject({ costUsd: 0.42, sessionId: "sess_ab12cd" });
  });
  it("check script exits 0 for a clean file even when another file fails, 1 for a failing file, never commits", async () => {
    const dir = tmp();
    git(dir, "init", "-q");
    symlinkSync(join(PROJECT_ROOT, "node_modules"), join(dir, "node_modules"));
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "es2020", module: "commonjs", noEmit: true }, include: ["*.ts"] }));
    writeFileSync(join(dir, "clean.ts"), FIXED);
    writeFileSync(join(dir, "bad.ts"), SRC);
    const run = async (file: string) => {
      await installCheck(realExec, dir, file);
      return (await realExec("sh", [CHECK_SCRIPT], { cwd: dir })).code;
    };
    expect(await run("clean.ts")).toBe(0);
    expect(await run("bad.ts")).toBe(1);
    writeFileSync(join(dir, "tsconfig.json"), "{ not json");
    expect(await run("clean.ts")).not.toBe(0);
    expect(git(dir, "status", "--porcelain")).not.toContain("ratchet");
  });
  it("preserves the nested-session guard and does not mislabel ordinary preflight failures", async () => {
    for (const marker of TIRION_SESSION_MARKERS) expect(inTirionSession({ [marker]: "1" })).toBe(true);
    expect(inTirionSession({ TIRION_BIN: "tirion" })).toBe(false);
    const bad = new TirionLauncher(async () => ({ code: 1, stdout: "", stderr: "Read-only file system: ~/.tirion" }), "chatgpt", "tirion");
    await expect(preflightTirion({}, bad)).rejects.toThrow(/Tirion preflight failed: exit 1[\s\S]*Read-only file system/);
    await expect(preflightTirion({}, bad)).rejects.not.toThrow(NESTED_TIRION_MESSAGE);
    await expect(preflightTirion({ TIRION_SANDBOX: "1" }, bad)).rejects.toThrow(new RegExp(`detected an active Tirion session; ${NESTED_TIRION_MESSAGE}`));
  });
  it("reruns on exit 75 and stops once it succeeds", async () => {
    let n = 0;
    const exec: Exec = async () => (++n < 3 ? { code: 75, stdout: "", stderr: "lost" } : { code: 0, stdout: "{}", stderr: "" });
    expect((await new TirionLauncher(exec, "chatgpt", "tirion").run("/t", "/w")).status).toBe("ok");
    expect(n).toBe(3);
    expect((await new TirionLauncher(async () => ({ code: 75, stdout: "", stderr: "" }), "chatgpt", "tirion").run("/t", "/w")).status).toBe("connection_lost");
  });
});

describe("repo lint and assertions", () => {
  it("counts added as-assertions only", () => {
    const d = ["+++ b/x.ts", "+const a = b as string;", "+const c = d as const;", "+import { x as y } from 'z';", "+const e = (f as Foo) as Bar;", "-const g = h as Q;"].join("\n");
    expect(countAssertions(d)).toBe(3);
  });
  it("detects upstream's eslint without --fix, else the lint script", () => {
    const w = tmp();
    mkdirSync(join(w, ".github", "workflows"), { recursive: true });
    writeFileSync(join(w, ".github", "workflows", "main.yml"), "steps:\n  - name: Lint\n    run: npx eslint --fix src\n");
    expect(detectLint(w, { lint: "eslint ." })).toEqual(["npx", "eslint", "src"]);
    const x = tmp();
    expect(detectLint(x, { lint: "eslint --fix ." })).toEqual(["npx", "eslint", "."]);
    expect(detectLint(x, { lint: "echo hi" })).toBeUndefined();
  });
});

describe("emit comparison and cost", () => {
  const opts = { target: 7, module: 1 };
  const e = (src: string) => emit(src, "a.ts", opts);
  it("treats a type assertion's extra parentheses as identical, a runtime change as different", () => {
    const a = e("export class E { s: string | undefined; constructor(c?: Error, t?: string) { this.s = c?.stack ?? t ?? undefined; } }");
    const b = e("export class E { s: string | undefined; constructor(c?: Error, t?: string) { this.s = (c?.stack ?? t ?? undefined) as string | undefined; } }");
    expect(a).not.toBe(b);
    expect(sameEmit(a, b)).toBe(true);
    expect(sameEmit(e("export const x = (1 + 2) * 3;"), e("export const x = 1 + 2 * 3;"))).toBe(false);
    expect(normalizeJs(e("export const x = ((1 + 2)) * 3;"))).toContain("(1 + 2) * 3");
    expect(sameEmit(e("export const f = () => ({ a: 1 });"), e("export const f = () => ({ a: 1 } as { a: number });"))).toBe(true);
    expect(sameEmit(e("export const x = (a: number) => a + 1;"), e("export const x = (a: number) => a + 2;"))).toBe(false);
  });
  it("prints a unified diff of two emits", async () => {
    const d = await unifiedDiff(realExec, "a\nb\n", "a\nc\n", "f.ts");
    expect(d).toContain("--- a/f.ts");
    expect(d).toContain("-b");
    expect(d).toContain("+c");
    expect(await unifiedDiff(realExec, "a\n", "a\n", "f.ts")).toBe("");
  });
  it("puts the emit diff into the retry task", () => {
    const t = buildTask({ file: "a.ts", diags: [], reproduceCommand: CHECK_CMD, emitDiff: "-x\n+y\n" });
    expect(t).toContain("byte-identical");
    expect(t).toContain("+y");
    expect(t).toContain("Fix types only");
  });
  it("reads the run's own micros, never the reference price", () => {
    const usage = {
      pricing_status: [{ reference_input_usd_micros_per_mtok: 2000000, reference_output_usd_micros_per_mtok: 10000000 }],
      total_usd_micros: 90000,
      subscription_covered_usd_micros: 90000,
      requests: [{ estimated_usd_micros: 384 }],
    };
    expect(parseCost(usage)).toEqual({ costUsd: 0.09, costMicros: 90000, coveredUsd: 0.09, coveredMicros: 90000 });
    expect(parseCost({ pricing_status: [{ reference_input_usd_micros_per_mtok: 2000000 }] }).costUsd).toBeUndefined();
    expect(parseCost({ requests: [{ estimated_usd_micros: 384 }, { estimated_usd_micros: 16 }] })).toMatchObject({ costMicros: 400, costUsd: 0.0004 });
    expect(parseCost({ cost_usd: 0.5 })).toMatchObject({ costUsd: 0.5, costMicros: 500000 });
  });
});

describe("verify", () => {
  it("flags every banned pattern on added lines only, by AST", () => {
    const src = ["const y: any = 1;", "const z = w!;", "const q = r!.s;", "const a = b as unknown as B;", "// @ts-ignore", "// @ts-expect-error", "if (a !== b) {}", "const s = 'x!';", ""].join("\n");
    const diff = ["--- a", "+++ b", "@@ -1,0 +1,9 @@", ...src.split("\n").slice(0, 8).map((l) => `+${l}`)].join("\n");
    expect(scanBanned(diff, src).map((h) => h.pattern)).toEqual(["any", "non-null !", "non-null !", "as unknown as", "@ts-ignore", "@ts-expect-error"]);
    expect(scanBanned("@@ -1,2 +1,2 @@\n const y: any = 1;\n+const z = 1;", "const y: any = 1;\nconst z = 1;\n")).toEqual([]);
  });
  it("allows definite-assignment assertions on property declarations", () => {
    const src = "class A {\n  protected el!: HTMLDivElement;\n}\nlet v!: number;\n";
    expect(scanBanned("@@ -1,0 +1,4 @@\n+class A {\n+  protected el!: HTMLDivElement;\n+}\n+let v!: number;", src)).toEqual([]);
    expect(scanBanned("@@ -1,0 +1,1 @@\n+const x = el!.y;", "const x = el!.y;\n").map((h) => h.pattern)).toEqual(["non-null !"]);
  });
  it("compares emitted JS without source maps", () => {
    const o = { inlineSourceMap: true, module: 1, target: 2 };
    expect(emit(SRC, "a.ts", o)).toBe(emit(FIXED, "a.ts", o));
    expect(emit(SRC, "a.ts", o)).not.toBe(emit("export function f(a) { return a + 1; }\n", "a.ts", o));
  });
  const setup = () => {
    const dir = tmp();
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "es2020", module: "commonjs", lib: ["es2020"] }, include: ["*.ts"] }));
    writeFileSync(join(dir, "a.ts"), SRC);
    writeFileSync(join(dir, "b.ts"), "export const b: number = 1;\n");
    return { dir, before: snapshot(dir) };
  };
  const base = { file: "a.ts", originalSource: SRC, changedFiles: ["a.ts"], diff: "+export function f(a: number) {}", exec: realExec };
  it("accepts a clean type-only fix", async () => {
    const { dir, before } = setup();
    expect(before.total).toBe(1);
    writeFileSync(join(dir, "a.ts"), FIXED);
    const r = await verify({ ...base, worktree: dir, before, buildCmd: ["node", "-e", "0"], testCmd: undefined });
    expect(r).toMatchObject({ ok: true, fileClean: true, totalAfter: 0, emitIdentical: true, onlyTargetFile: true });
  });
  it("rejects each kind of failure", async () => {
    const { dir, before } = setup();
    const run = (extra: object) => verify({ ...base, worktree: dir, before, buildCmd: undefined, testCmd: undefined, ...extra });
    expect((await run({})).reasons).toContain("file still has strict errors");
    writeFileSync(join(dir, "a.ts"), "export function f(a: number) { return a + 1; }\n");
    expect((await run({})).reasons).toEqual(["transpiled JS differs"]);
    writeFileSync(join(dir, "a.ts"), FIXED);
    expect((await run({ buildCmd: ["node", "-e", "process.exit(1)"] })).reasons).toEqual(["build failed"]);
    expect((await run({ testCmd: ["node", "-e", "process.exit(1)"] })).reasons).toEqual(["tests failed"]);
    writeFileSync(join(dir, "a.ts"), "export function f(a: number) { return a; }\nlet q: any;\n");
    expect((await run({ diff: "@@ -1,0 +2,1 @@\n+let q: any;" })).reasons).toContain("banned pattern: any");
    writeFileSync(join(dir, "a.ts"), FIXED);
    expect((await run({ changedFiles: ["a.ts", "b.ts"] })).reasons).toEqual(["changed other files: b.ts"]);
    writeFileSync(join(dir, "b.ts"), "export const b = (x) => x;\n");
    expect((await run({})).reasons).toEqual(["strict errors rose elsewhere"]);
  });
});
