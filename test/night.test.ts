import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main, type CliDeps } from "../src/cli.js";
import type { RunReport } from "../src/commands.js";
import { GhOps } from "../src/gh.js";
import { fileId } from "../src/harvest/harvest.js";
import { Ledger } from "../src/ledger/ledger.js";
import { RunLog } from "../src/log/runLog.js";
import { byInstant, DEFAULTS, HEARTBEAT_INTERVAL_MS, nightWithReport, runNight, type NightDeps, type NightOpts } from "../src/night.js";
import { parseRepos, ReposError } from "../src/repos.js";
import { collectReport, renderHtml, renderMarkdown, reportNow } from "../src/report.js";
import { fakeExec, makeOrigin } from "./env.js";
import { GitOps } from "../src/git.js";

const tmp = () => mkdtempSync(join(tmpdir(), "night-"));
const REPO = "me/fork";

describe("repos.yaml", () => {
  it("parses forks, comments and quotes", () => {
    const f = parseRepos('# c\nforks:\n  - repo: a/b\n    sonar_org: o # x\n    sonar_project: "<K>"\n    provider_profile: chatgpt\n  - repo: c/d\n    provider_profile: chatgpt\n');
    expect(f).toEqual([{ repo: "a/b", sonarOrg: "o", sonarProject: "<K>", providerProfile: "chatgpt" }, { repo: "c/d", sonarOrg: "", sonarProject: "", providerProfile: "chatgpt" }]);
  });
  it("rejects bad input", () => {
    for (const t of ["", "forks:\n", "x: 1\n", "forks:\n  - repo: nope\n", "forks:\n  - bad: 1\n", "forks:\n  ???\n", "forks:\n    repo: a/b\n"]) expect(() => parseRepos(t)).toThrow(ReposError);
  });
  it("the shipped repos.yaml lists both forks", () => {
    const f = parseRepos(readFileSync(join(__dirname, "..", "repos.yaml"), "utf8"));
    expect(f.map((x) => x.repo)).toEqual(["ananyasaras/obsidian-linter", "ananyasaras/express-openapi-validator"]);
    expect(f[1]?.sonarProject).toBe("ananyasaras_express-openapi-validator");
  });
});

function clock() {
  const c = { t: Date.parse("2026-12-20T22:00:00Z") };
  return { c, now: () => new Date(c.t), sleep: async (ms: number) => { c.t += ms; } };
}
const report = (kinds: (string | undefined)[], waitUntil?: string): RunReport => ({
  fork: REPO,
  reasons: {},
  items: kinds.map((k, i) => ({ fileId: `f${i}`, file: `f${i}.ts`, outcome: { state: undefined, stop: k ? { kind: k as "wait", reason: "r" } : undefined, costUsd: 0, prUrl: undefined, waitUntil } })),
});
const base = (stateDir: string): NightOpts => ({
  forks: [{ repo: REPO, sonarOrg: "o", sonarProject: "k", providerProfile: "chatgpt" }, { repo: "me/second", sonarOrg: "o", sonarProject: "<PLACEHOLDER>", providerProfile: "chatgpt" }],
  hours: 3, stateDir, maxItems: 3, heartbeatMs: DEFAULTS.heartbeatMs, harvestEveryMs: DEFAULTS.harvestEveryMs,
});
const events = (log: RunLog) => readFileSync(log.path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { event: string; [k: string]: unknown });

describe("night loop", () => {
  it("works, idles with hourly re-harvest and sync, heartbeats every 10 minutes, skips the placeholder fork, stops at the limit", async () => {
    const k = clock();
    const log = new RunLog(join(tmp(), "n.jsonl"), k.now);
    const calls: string[] = [];
    const seq = [report(["merged"]), report(["parked"]), report([])];
    let tick: (() => void) | undefined;
    const deps: NightDeps = {
      now: k.now,
      sleep: async (ms) => { k.c.t += ms; for (let minute = 0; minute < ms; minute += 60_000) tick?.(); },
      startHeartbeat: (cb, intervalMs) => { expect(intervalMs).toBe(HEARTBEAT_INTERVAL_MS); tick = cb; return () => undefined; },
      runFork: async (o) => { calls.push(`${o.repo}@${(k.c.t - Date.parse("2026-12-20T22:00:00Z")) / 60000}`); return seq.shift() ?? report([]); },
      syncFork: async () => "up_to_date",
    };
    const sum = await runNight(base(tmp()), deps, log);
    expect(calls.slice(0, 3)).toEqual([`${REPO}@0`, `${REPO}@0`, `${REPO}@0`]);
    expect(calls[3]).toBe(`${REPO}@60`);
    expect(calls).toHaveLength(5);
    expect(sum.skipped).toEqual(["me/second"]);
    expect(sum.states[REPO]).toBe("idle");
    const ev = events(log);
    expect(ev.filter((e) => e.event === "night.heartbeat").length).toBeGreaterThanOrEqual(15);
    expect(ev.some((e) => e.event === "night.skip_fork")).toBe(true);
    expect(ev.at(-1)?.event).toBe("night.end");
    expect(k.c.t).toBe(Date.parse("2026-12-20T22:00:00Z") + 3 * 3600_000);
  });
  it("passes the deadline into in-flight fork work and starts no new fork after budget", async () => {
    const k = clock();
    const runsDir = tmp();
    const log = new RunLog(join(runsDir, "budget.jsonl"), k.now);
    const startedAt = k.c.t;
    const deadlines: number[] = [];
    let calls = 0;
    let syncCalls = 0;
    const lines = await nightWithReport({ ...base(tmp()), hours: 0.25, forks: [{ repo: REPO, sonarOrg: "o", sonarProject: "k", providerProfile: "chatgpt" }] }, {
      now: k.now,
      sleep: k.sleep,
      runFork: async (o) => {
        calls += 1;
        deadlines.push(o.deadlineAt ?? -1);
        k.c.t += 15 * 60_000 + 1;
        return report([]);
      },
      syncFork: async () => { syncCalls += 1; return "up_to_date"; },
    }, log, runsDir);
    expect(calls).toBe(1);
    expect(syncCalls).toBe(0);
    expect(deadlines).toEqual([startedAt + 15 * 60_000]);
    expect(events(log).find((event) => event.event === "night.end")).toMatchObject({ ts: new Date(startedAt + 15 * 60_000 + 1).toISOString() });
    expect(lines[1]).toMatch(/^report: /);
    expect(readFileSync(lines[1]?.replace("report: ", "") ?? "", "utf8")).toContain("# Morning report");
  });
  it("keeps one-minute heartbeats arriving during a slow fixer call", async () => {
    const stateDir = tmp();
    const log = new RunLog(join(stateDir, "slow.jsonl"));
    const k = clock();
    let workActive = false;
    let heartbeatsDuringWork = 0;
    const deps: NightDeps = {
      now: k.now,
      sleep: async (ms) => { k.c.t += ms; },
      startHeartbeat: (callback, intervalMs) => {
        expect(intervalMs).toBe(HEARTBEAT_INTERVAL_MS);
        const timer = setInterval(() => { callback(); if (workActive) heartbeatsDuringWork += 1; }, 2);
        return () => clearInterval(timer);
      },
      runFork: async () => {
        workActive = true;
        await new Promise<void>((resolve) => setTimeout(resolve, 24));
        workActive = false;
        k.c.t += 3_600_000;
        return report(["parked"]);
      },
      syncFork: async () => "up_to_date",
    };
    const sum = await runNight({ ...base(stateDir), hours: 1, forks: [{ repo: REPO, sonarOrg: "o", sonarProject: "k", providerProfile: "chatgpt" }] }, deps, log);
    const data = collectReport({ stateDir: tmp(), logDirs: [join(stateDir, "missing")], now: new Date() });
    const logData = collectReport({ stateDir: tmp(), logDirs: [join(stateDir, "logs"), stateDir], now: new Date() });
    expect(sum.cycles).toBeGreaterThan(0);
    expect(heartbeatsDuringWork).toBeGreaterThan(0);
    expect(events(log).filter((e) => e.event === "night.heartbeat").length).toBeGreaterThan(0);
    expect(data.longestHeartbeatGapSeconds).toBeNull();
    expect(logData.heartbeats).toBeGreaterThan(0);
    expect(logData.longestHeartbeatGapSeconds).toEqual(expect.any(Number));
    expect(logData.longestHeartbeatGapSeconds).toBeLessThan(10);
  });
  it("polls every heartbeat while only usage-limit waits remain, and logs the state", async () => {
    const k = clock();
    const log = new RunLog(join(tmp(), "w.jsonl"), k.now);
    let n = 0;
    const deps: NightDeps = { now: k.now, sleep: k.sleep, runFork: async () => { n += 1; return report(["wait"], "2026-12-21T01:00:00Z"); }, syncFork: async () => "synced" };
    const sum = await runNight({ ...base(tmp()), hours: 1, forks: [{ repo: REPO, sonarOrg: "o", sonarProject: "k", providerProfile: "chatgpt" }] }, deps, log);
    expect(n).toBe(6);
    expect(sum.states[REPO]).toBe("waiting_for_reset");
    expect(events(log).filter((e) => e.event === "night.waiting_for_reset")[0]?.until).toBe("2026-12-21T01:00:00Z");
  });
  it("logs the earliest reset time when several items wait", async () => {
    const k = clock();
    const log = new RunLog(join(tmp(), "o.jsonl"), k.now);
    const rep: RunReport = report(["wait", "wait", "wait"]);
    const times = ["2026-12-21T05:00:00.000Z", "2026-12-21T01:30:00.000Z", "2026-12-20T23:59:59.000Z"];
    rep.items.forEach((it, i) => { it.outcome.waitUntil = times[i]; });
    await runNight({ ...base(tmp()), hours: 0.1, forks: [{ repo: REPO, sonarOrg: "o", sonarProject: "k", providerProfile: "chatgpt" }] }, { now: k.now, sleep: k.sleep, runFork: async () => rep, syncFork: async () => "up_to_date" }, log);
    expect(events(log).find((e) => e.event === "night.waiting_for_reset")?.until).toBe("2026-12-20T23:59:59.000Z");
  });
  it("picks the genuinely earliest reset across UTC offsets and ignores unparseable values", async () => {
    const k = clock();
    const log = new RunLog(join(tmp(), "z.jsonl"), k.now);
    const rep: RunReport = report(["wait", "wait", "wait", "wait"]);
    // 03:00+05:00 is 22:00Z the day before: earliest, though it sorts last as a string.
    const times = ["2026-12-21T01:00:00Z", "2026-12-21T03:00:00+05:00", "not a date", "2026-12-21T00:30:00-02:00"];
    rep.items.forEach((it, i) => { it.outcome.waitUntil = times[i]; });
    await runNight({ ...base(tmp()), hours: 0.1, forks: [{ repo: REPO, sonarOrg: "o", sonarProject: "k", providerProfile: "chatgpt" }] }, { now: k.now, sleep: k.sleep, runFork: async () => rep, syncFork: async () => "up_to_date" }, log);
    expect(events(log).find((e) => e.event === "night.waiting_for_reset")?.until).toBe("2026-12-21T03:00:00+05:00");
    expect(byInstant("x", "x")).toBe(0);
    expect(byInstant("2026-12-21T01:00:00Z", "2026-12-21T01:00:00Z")).toBe(0);
  });
  it("timestamped log file names sort chronologically under the report's comparator", () => {
    const names = ["2026-12-20T09-59-29-431Z.jsonl", "2026-12-19T10-04-16-044Z.jsonl", "2026-12-19T10-04-16-045Z.jsonl", "2026-12-19T09-59-59-999Z.jsonl"];
    expect([...names].sort((a, b) => a.localeCompare(b, "en"))).toEqual(["2026-12-19T09-59-59-999Z.jsonl", "2026-12-19T10-04-16-044Z.jsonl", "2026-12-19T10-04-16-045Z.jsonl", "2026-12-20T09-59-29-431Z.jsonl"]);
  });
  it("re-harvests at once after a sync that brought commits, and survives errors and a failing sync", async () => {
    const k = clock();
    const log = new RunLog(join(tmp(), "e.jsonl"), k.now);
    let n = 0;
    const deps: NightDeps = {
      now: k.now, sleep: k.sleep,
      runFork: async () => { n += 1; if (n === 1) throw new Error("boom"); return report([]); },
      syncFork: async () => { throw new Error("sync down"); },
    };
    const sum = await runNight({ ...base(tmp()), hours: 0.5, forks: [{ repo: REPO, sonarOrg: "o", sonarProject: "k", providerProfile: "chatgpt" }] }, deps, log);
    const names = events(log).map((e) => e.event);
    expect(names).toContain("night.error");
    expect(sum.states[REPO]).toBe("idle");
    const k2 = clock();
    const log2 = new RunLog(join(tmp(), "s.jsonl"), k2.now);
    let m = 0;
    await runNight({ ...base(tmp()), hours: 0.2, forks: [{ repo: REPO, sonarOrg: "o", sonarProject: "k", providerProfile: "chatgpt" }] }, { now: k2.now, sleep: k2.sleep, runFork: async () => { m += 1; return report([]); }, syncFork: async () => (m < 3 ? "synced" : "diverged") }, log2);
    expect(m).toBeGreaterThanOrEqual(3);
  });
  it("runs profile-specific preflight before baselines or loop work and refuses failures", async () => {
    const k = clock();
    const log = new RunLog(join(tmp(), "preflight.jsonl"), k.now);
    const order: string[] = [];
    await expect(runNight({ ...base(tmp()), hours: 0.1, forks: [{ repo: REPO, sonarOrg: "o", sonarProject: "k", providerProfile: "chatgpt" }] }, {
      now: k.now, sleep: k.sleep, preflight: async (profiles) => { expect(profiles).toEqual(["chatgpt"]); order.push("preflight"); throw new Error("preflight real error"); },
      baseline: async () => { order.push("baseline"); return 1; }, runFork: async () => { order.push("run"); return report([]); }, syncFork: async () => "up_to_date",
    }, log)).rejects.toThrow("preflight real error");
    expect(order).toEqual(["preflight"]);
  });
  it("stops after three consecutive environment/provider failures", async () => {
    const k = clock();
    const log = new RunLog(join(tmp(), "breaker.jsonl"), k.now);
    let calls = 0;
    const deps: NightDeps = {
      now: k.now, sleep: k.sleep, syncFork: async () => "up_to_date",
      runFork: async () => {
        calls += 1;
        return { fork: REPO, reasons: {}, items: [{ fileId: `f${calls}`, file: `f${calls}.ts`, outcome: { state: undefined, stop: { kind: "wait", code: "provider_error", reason: "read-only sandbox" }, costUsd: 0, prUrl: undefined, waitUntil: undefined } }] };
      },
    };
    await runNight({ ...base(tmp()), hours: 1, forks: [{ repo: REPO, sonarOrg: "o", sonarProject: "k", providerProfile: "chatgpt" }] }, deps, log);
    expect(calls).toBe(3);
    expect(events(log).some((e) => e.event === "night.provider_circuit_breaker")).toBe(true);
  });
  it("ends at once when every fork is skipped", async () => {
    const k = clock();
    const log = new RunLog(join(tmp(), "x.jsonl"), k.now);
    const sum = await runNight({ ...base(tmp()), forks: [{ repo: "a/b", sonarOrg: "", sonarProject: "k", providerProfile: "chatgpt" }] }, { now: k.now, sleep: k.sleep, runFork: async () => report([]), syncFork: async () => "up_to_date" }, log);
    expect(sum.skipped).toEqual(["a/b"]);
  });
});

function seedState() {
  const stateDir = tmp();
  const logs = join(stateDir, "logs");
  mkdirSync(join(stateDir, "items"), { recursive: true });
  mkdirSync(logs, { recursive: true });
  const l = new Ledger(join(stateDir, "ledger.sqlite"));
  l.addBaseline(REPO, 10, "2026-01-01T00:00:00.000Z");
  const put = (file: string, to: string[], ctx?: object) => {
    const e = l.enqueue(REPO, file);
    for (const s of to) l.transition(e.id, s as "fixing");
    if (ctx) writeFileSync(join(stateDir, "items", `${fileId(REPO, file)}.json`), JSON.stringify({ repo: REPO, file, ...ctx }));
  };
  const merged = ["fixing", "patched", "pushed", "pr_open", "gate_pending", "merged"];
  put("a.ts", merged, { before: { total: 10 }, verify: { totalBefore: 10, totalAfter: 9, emitIdentical: true }, sessions: ["sess_1", "sess_2"], costUsd: 0.5, coveredUsd: 0.5, prUrl: "https://x/pull/1" });
  put("hand.ts", merged, { before: { total: 9 }, verify: { totalBefore: 9, totalAfter: 8, emitIdentical: false } });
  put("p.ts", ["fixing", "parked"], { before: { total: 8 }, stop: { kind: "parked", code: "strict_lint_conflict", reason: "verify failed: lint failed\nline2 <b>" } });
  put("w.ts", ["fixing", "patched", "pushed", "pr_open", "gate_pending", "pr_for_human"], { stop: { kind: "human", code: "ci_red", reason: "CI red" }, prUrl: "https://x/pull/2" });
  put("r.ts", ["fixing", "waiting_for_reset"], {});
  put("q.ts", []);
  l.close();
  writeFileSync(join(logs, "a.jsonl"), [
    { event: "provider_wait", ts: "2026-12-20T10:00:00Z" }, { event: "run.recovered", fileIds: ["x", "y"], ts: "2026-12-20T10:00:00Z" },
    { event: "workflow.resume", ts: "2026-12-20T10:00:00Z" }, { event: "night.start", ts: "2026-12-20T10:00:00Z" }, { event: "night.state", ts: "2026-12-20T10:00:00Z" },
    { event: "night.heartbeat", ts: "2026-12-20T10:01:00Z" }, { event: "night.heartbeat", ts: "2026-12-20T10:02:00Z" }, { event: "night.end", ts: "2026-12-20T10:03:00Z" },
    { event: "night.error", ts: "2026-12-20T10:00:00Z" }, { event: "night.skip_fork", repo: "me/second", ts: "2026-12-20T10:00:00Z" }, { event: "fixer.start", fileId: fileId(REPO, "a.ts"), ts: "2026-12-20T10:00:00Z" }, { event: "provider_wait", ts: "2026-01-01T00:00:00Z" },
  ].map((e) => JSON.stringify(e)).join("\n") + "\nnot json\n");
  return stateDir;
}

describe("morning report", () => {
  it("takes every number from the ledger, item records and logs", () => {
    const stateDir = seedState();
    const d = collectReport({ stateDir, logDirs: [join(stateDir, "logs"), join(stateDir, "nope")], since: new Date("2026-06-01T00:00:00Z"), now: new Date("2026-12-21T06:00:00Z") });
    expect(d.repos).toEqual([{ repo: REPO, before: 10, after: 9, removed: 1, merged: 2, waitingForYou: 1, parked: 1, queued: 1, waitingForReset: 1 }]);
    expect(d.ratcheted.map((r) => r.file)).toEqual(["a.ts"]);
    expect(d.mergedUnproven).toBe(1);
    expect(d.parked[0]).toMatchObject({ code: "strict_lint_conflict", reason: "verify failed: lint failed" });
    expect(d.waiting[0]?.reason).toBe("ci_red: CI red");
    expect(d).toMatchObject({ sessions: 2, costUsd: 0.5, coveredUsd: 0.5, providerWaits: 1, crashRecoveries: 2, resumes: 1, nightCycles: 1, heartbeats: 2, nightErrors: 1, skippedForks: ["me/second"], longestHeartbeatGapSeconds: 60 });
    expect(d.selfAssessment).toContain("merged 2, parked 1, waiting 2, still queued 1 (tried 1 this run)");
    expect(d).toMatchObject({ attempted: 6, merged: 2, parkedCount: 1, waitingCount: 2, queuedCount: 1, triedThisRun: 1 });
    expect(d.heartbeatCheck).toMatchObject({ status: "stale", ageMinutes: expect.any(Number) });
    const md = renderMarkdown(d);
    expect(md).toContain("| me/fork | 10 | 9 | 2 | 1 | 1 | 1 | 1 |");
    expect(md).toContain("[PR](https://x/pull/1)");
    expect(md).toContain("**strict_lint_conflict**");
    expect(md).toContain("merged without a recorded emit proof");
    const html = renderHtml(d);
    expect(html).toContain("<!doctype html>");
    expect(html).toContain('<a href="https://x/pull/1">PR</a>');
    expect(html).not.toContain("<b>");
  });
  it("names never-attempted parks, groups lint parks by rule, and reports cost and size per merged file", () => {
    const stateDir = tmp();
    const l = new Ledger(join(stateDir, "ledger.sqlite"));
    const park = (f: string) => { const e = l.enqueue(REPO, f); l.transition(e.id, "parked"); };
    park("never.ts");
    const lint = l.enqueue(REPO, "lint.ts"); l.transition(lint.id, "fixing"); l.transition(lint.id, "parked");
    const m = l.enqueue(REPO, "m.ts");
    for (const s of ["fixing", "patched", "pushed", "pr_open", "gate_pending", "merged"]) l.transition(m.id, s as "fixing");
    l.close();
    mkdirSync(join(stateDir, "items"), { recursive: true });
    const out = "src/lint.ts\n  44:33  error  This assertion is unnecessary  @typescript-eslint/no-unnecessary-type-assertion\n  50:1  error  Another  @typescript-eslint/no-unnecessary-type-assertion";
    writeFileSync(join(stateDir, "items", `${fileId(REPO, "lint.ts")}.json`), JSON.stringify({ stop: { kind: "parked", code: "strict_lint_conflict", reason: `verify failed: lint failed\n${out}` }, sessions: ["s"], lintOutput: out }));
    writeFileSync(join(stateDir, "items", `${fileId(REPO, "m.ts")}.json`), JSON.stringify({ costUsd: 0.02, linesChanged: 4, verify: { emitIdentical: true, totalBefore: 2, totalAfter: 1 } }));
    const d = collectReport({ stateDir, logDirs: [], now: new Date("2026-12-21T06:00:00Z") });
    expect(d.parked.find((r) => r.file === "never.ts")?.code).toBe("triage_parked");
    expect(d.parked.find((r) => r.file === "lint.ts")).toMatchObject({ code: "strict_lint_conflict", rules: ["@typescript-eslint/no-unnecessary-type-assertion"] });
    expect(d).toMatchObject({ triageParkedCount: 1, lintByRule: [{ rule: "@typescript-eslint/no-unnecessary-type-assertion", count: 1 }], costPerMergedUsd: 0.02, avgLinesPerMerged: 4 });
    const md = renderMarkdown(d);
    expect(md).toContain("### Lint parks by failing rule");
    expect(md).toContain("Cost per merged file: $0.02; average lines changed per merged PR: 4");
    expect(renderHtml(d)).toContain("Lint parks by failing rule");
  });
  it("builds the board after the report, and a board failure never fails the night", async () => {
    const mk = (board: NightDeps["board"]) => {
      const k = clock();
      const log = new RunLog(join(tmp(), "n.jsonl"));
      const deps: NightDeps = { now: k.now, sleep: k.sleep, runFork: async () => report([]), syncFork: async () => "up_to_date", ...(board ? { board } : {}) };
      return { log, run: () => nightWithReport({ ...base(tmp()), hours: 0.05, forks: [{ repo: REPO, sonarOrg: "o", sonarProject: "k", providerProfile: "chatgpt" }] }, deps, log, tmp()) };
    };
    const good = mk(async () => "/x/board.html");
    expect((await good.run()).at(-1)).toBe("board: /x/board.html");
    const bad = mk(async () => { throw new Error("no dist"); });
    const lines = await bad.run();
    expect(lines.some((l) => l.startsWith("board:"))).toBe(false);
    expect(lines[1]).toMatch(/^report: /);
    expect(readFileSync(bad.log.path, "utf8")).toContain('"night.board_failed"');
  });
  it("is honest when there is nothing", () => {
    const d = collectReport({ stateDir: tmp(), logDirs: [], now: new Date("2026-12-21T06:00:00Z") });
    expect(d.repos).toEqual([]);
    expect(d.selfAssessment).toContain("merged 0, parked 0, waiting 0, still queued 0 (tried 0 this run)");
    expect(renderMarkdown(d)).toContain("(no items in the ledger)");
    expect(renderHtml(d)).toContain("No items in the ledger.");
  });
  it("calls low yield when parked outnumber merged, and writes both files", () => {
    const stateDir = tmp();
    const l = new Ledger(join(stateDir, "ledger.sqlite"));
    for (const f of ["a.ts", "b.ts", "c.ts"]) { const e = l.enqueue(REPO, f); l.transition(e.id, "fixing"); l.transition(e.id, "parked"); }
    const e = l.enqueue(REPO, "m.ts");
    for (const s of ["fixing", "patched", "pushed", "pr_open", "gate_pending", "merged"]) l.transition(e.id, s as "fixing");
    l.close();
    const out = tmp();
    const r = reportNow(stateDir, out, undefined, new Date("2026-12-21T06:00:00Z"));
    expect(readFileSync(r.md, "utf8")).toContain("low yield");
    expect(readFileSync(r.html, "utf8")).toContain("Morning report 2026-12-21");
  });
});

describe("night and report commands", () => {
  const d = (over: Partial<CliDeps> = {}): CliDeps => ({ env: {}, initFork: async () => ({ prUrl: undefined, skipped: true }), run: async () => report([]), ...over });
  const call = async (argv: string[], deps: CliDeps) => { const lines: string[] = []; return { code: await main(argv, (l) => lines.push(l), deps), lines }; };
  it("night validates hours, items and the config, then prints the report paths", async () => {
    let seen: NightOpts | undefined;
    const deps = d({ night: async (o) => { seen = o; return ["night: ok"]; } });
    const ok1 = await call(["night", "--hours", "2"], deps);
    expect(ok1).toEqual({ code: 0, lines: ["provider profiles: chatgpt", "night: ok"] });
    expect(seen?.hours).toBe(2);
    expect(seen?.forks).toHaveLength(2);
    expect(seen?.maxItems).toBe(DEFAULTS.maxItems);
    for (const a of [["--hours", "0"], ["--hours", "x"], ["--hours", "30"], ["--max-items", "0"], ["--config", "nope.yaml"]]) expect((await call(["night", ...a], deps)).code).toBe(2);
    const bad = join(tmp(), "bad.yaml");
    writeFileSync(bad, "nonsense\n");
    expect((await call(["night", "--config", bad], deps)).code).toBe(2);
    expect((await call(["night"], d())).code).toBe(0);
  });
  it("report prints both paths and validates --since", async () => {
    let since: Date | undefined;
    const deps = d({ report: (_s, _r, s) => { since = s; return { md: "m.md", html: "m.html" }; } });
    expect(await call(["report", "--since", "2026-12-20T00:00:00Z"], deps)).toEqual({ code: 0, lines: ["report: m.md", "report: m.html"] });
    expect(since?.toISOString()).toBe("2026-12-20T00:00:00.000Z");
    expect((await call(["report", "--since", "junk"], deps)).code).toBe(2);
    expect((await call(["report"], d())).code).toBe(0);
  });
  it("nightWithReport runs the loop and writes the report", async () => {
    const k = clock();
    const runsDir = tmp();
    const lines = await nightWithReport({ ...base(seedState()), hours: 0.1 }, { now: k.now, sleep: k.sleep, runFork: async () => report([]), syncFork: async () => "up_to_date" }, new RunLog(join(runsDir, "n.jsonl"), k.now), runsDir);
    expect(lines[0]).toContain("night: ");
    expect(readFileSync(lines[1]?.replace("report: ", "") ?? "", "utf8")).toContain("Morning report");
  });
});

describe("fork sync and fast-forward", () => {
  const run = (code: number, stdout: string, stderr = "") => new GhOps(async () => ({ code, stdout, stderr })).syncFork("a/b");
  it("maps gh repo sync outcomes and never forces", async () => {
    expect(await run(0, "Synced the master branch")).toBe("synced");
    expect(await run(0, "already up-to-date")).toBe("up_to_date");
    expect(await run(1, "", "can't sync because there are diverging commits")).toBe("diverged");
    await expect(run(1, "", "network down")).rejects.toThrow(/sync failed/);
    let args: string[] = [];
    await new GhOps(async (_c, a) => { args = a; return { code: 0, stdout: "", stderr: "" }; }).syncFork("a/b");
    expect(args).toEqual(["repo", "sync", "a/b"]);
  });
  it("fast-forwards a clone only when it can", async () => {
    const origin = makeOrigin();
    const fake = fakeExec(origin.url);
    const g = new GitOps(fake.exec);
    const dir = join(tmp(), "c");
    await g.ensureClone(`${origin.url}.git`, dir);
    expect(await g.fastForward(dir, "main")).toBe(true);
    expect(await g.fastForward(dir, "nonexistent")).toBe(false);
  });
});
