import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { recordBaseline, runFork, type RunOpts } from "../src/commands.js";
import type { Exec } from "../src/exec.js";
import { fileId } from "../src/harvest/harvest.js";
import { Ledger } from "../src/ledger/ledger.js";
import { RunLog } from "../src/log/runLog.js";
import { runNight, type NightDeps } from "../src/night.js";
import { collectReport } from "../src/report.js";
import { SonarClient } from "../src/sonar.js";
import { TirionLauncher } from "../src/fixer.js";
import { fakeExec, makeOrigin } from "./env.js";

const gate = async () => ({ ok: true, status: 200, json: async () => ({ projectStatus: { status: "OK" } }) });

/** Two forks, each with its own origin and its own gh state, behind one exec; both contain a.ts. */
function twoForks() {
  const forks = ["me/one", "me/two"].map((repo) => {
    const origin = makeOrigin();
    return { repo, origin, fake: fakeExec(origin.url) };
  });
  const pick = (args: string[]) => forks.find((f) => args.some((a) => a === f.repo || a.includes(`repos/${f.repo}/`)));
  const exec: Exec = async (cmd, args, o) => {
    if (cmd === "gh") {
      const f = pick(args);
      if (!f) return { code: 1, stdout: "", stderr: "unrouted gh call" };
      if (args[0] === "repo" && args[1] === "view") {
        return { code: 0, stderr: "", stdout: JSON.stringify({ nameWithOwner: f.repo, url: f.origin.url, isFork: true, parent: { owner: { login: "up" }, name: "x" }, defaultBranchRef: { name: "main" } }) };
      }
      return f.fake.exec(cmd, args, o);
    }
    if (cmd === "tirion") {
      const f = forks.find((x) => (o?.cwd ?? "").includes(fileId(x.repo, "a.ts")));
      return (f ?? (forks[0] as (typeof forks)[number])).fake.exec(cmd, args, o);
    }
    return forks[0]?.fake.exec(cmd, args, o) as ReturnType<Exec>;
  };
  return { forks, exec };
}

const opts = (repo: string, stateDir: string): RunOpts => ({ repo, owner: "me", stateDir, providerProfile: "chatgpt", sonarOrg: "o", sonarProjectKey: "k", maxItems: 3, wait: false });
const deps = (exec: Exec) => ({ exec, classifier: { classify: async () => "park" as const }, sonar: new SonarClient("k", undefined, gate), tirion: new TirionLauncher(exec, "chatgpt", "tirion"), sleep: async () => undefined, gateTimeoutMs: 0, pollMs: 1 });

describe("two forks sharing one state dir and ledger", () => {
  it("keeps ids, worktrees, branches, PRs and ledger rows apart for the same file path", async () => {
    const { forks, exec } = twoForks();
    const stateDir = mkdtempSync(join(tmpdir(), "two-"));
    const log = new RunLog(join(stateDir, "l.jsonl"));
    const clock = { t: Date.parse("2026-12-20T22:00:00Z") };
    const night: NightDeps = {
      now: () => new Date(clock.t),
      sleep: async (ms) => { clock.t += ms; },
      runFork: (o, l) => runFork(o, { ...deps(exec), now: () => new Date(clock.t) }, l),
      syncFork: async () => "up_to_date",
      baseline: (o, l) => recordBaseline(o, exec, l),
    };
    await runNight({ forks: forks.map((f) => ({ repo: f.repo, sonarOrg: "o", sonarProject: "k", providerProfile: "chatgpt" })), hours: 0.2, stateDir, maxItems: 3, heartbeatMs: 600_000, harvestEveryMs: 3_600_000 }, night, log);

    const idOne = fileId("me/one", "a.ts");
    const idTwo = fileId("me/two", "a.ts");
    expect(idOne).not.toBe(idTwo);
    const l = new Ledger(join(stateDir, "ledger.sqlite"));
    try {
      expect(l.list().map((e) => [e.repo, e.file, e.state])).toEqual([["me/one", "a.ts", "merged"], ["me/two", "a.ts", "merged"]]);
      expect(l.baselines().map((b) => [b.repo, b.total])).toEqual([["me/one", 1], ["me/two", 1]]);
    } finally {
      l.close();
    }
    for (const f of forks) {
      const id = fileId(f.repo, "a.ts");
      expect(existsSync(join(stateDir, "worktrees", id))).toBe(true);
      expect(execFileSync("git", ["-C", f.origin.bare, "branch", "--list", `ratchet/${id}`]).toString()).toContain(id);
      expect(f.fake.state.merged).toBe(true);
      expect(f.fake.state.tirionCalls).toBe(1);
      const ctx = JSON.parse(readFileSync(join(stateDir, "items", `${id}.json`), "utf8")) as { repo: string; branch: string };
      expect(ctx).toMatchObject({ repo: f.repo, branch: `ratchet/${id}` });
    }
    // The report: both repos, each with its own harvested baseline, never the other's numbers.
    const d = collectReport({ stateDir, logDirs: [], now: new Date() });
    expect(d.repos.map((r) => [r.repo, r.before, r.after, r.merged])).toEqual([["me/one", 1, 0, 1], ["me/two", 1, 0, 1]]);
  });

  it("a fork whose queued item is already leased by another repo's run does not break triage", async () => {
    const { forks, exec } = twoForks();
    const stateDir = mkdtempSync(join(tmpdir(), "two2-"));
    const log = new RunLog(join(stateDir, "l.jsonl"));
    await runFork(opts("me/one", stateDir), deps(exec), log);
    const r = await runFork(opts("me/two", stateDir), deps(exec), log);
    expect(r.items.map((i) => i.file)).toEqual(["a.ts"]);
    expect(r.items[0]?.fileId).toBe(fileId("me/two", "a.ts"));
    expect(forks[1]?.fake.state.merged).toBe(true);
  });
});

describe("baseline in the report", () => {
  const now = new Date("2026-12-21T06:00:00Z");
  const since = new Date("2026-12-20T00:00:00Z");

  it("spans every night, from the first recorded baseline to the latest, whatever the log window", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "bl-"));
    const l = new Ledger(join(stateDir, "ledger.sqlite"));
    l.addBaseline("me/one", 500, "2026-12-19T00:00:00.000Z");
    l.addBaseline("me/one", 420, "2026-12-20T22:00:00.000Z");
    l.enqueue("me/one", "x.ts");
    l.close();
    const d = collectReport({ stateDir, logDirs: [], since, now });
    expect(d.repos[0]).toMatchObject({ before: 500, after: 420, removed: 80 });
    expect(d.selfAssessment).toContain("80 of 500 strict-only errors removed since the first night");
  });

  it("counts proven merges made before the first baseline and after the latest one", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "bl-"));
    mkdirSync(join(stateDir, "items"), { recursive: true });
    const l = new Ledger(join(stateDir, "ledger.sqlite"));
    for (const [file, removed] of [["early.ts", 3], ["late.ts", 2]] as const) {
      const e = l.enqueue("me/one", file);
      for (const s of ["fixing", "patched", "pushed", "pr_open", "gate_pending", "merged"] as const) l.transition(e.id, s);
      const verify = { totalBefore: 10, totalAfter: 10 - removed, emitIdentical: true };
      writeFileSync(join(stateDir, "items", `${fileId("me/one", file)}.json`), JSON.stringify({ repo: "me/one", file, verify }));
    }
    // early.ts merged before the only baseline, late.ts after it: the merge times are rewritten to say so.
    l.addBaseline("me/one", 100, "2026-12-20T00:00:00.000Z");
    l.close();
    const db = new DatabaseSync(join(stateDir, "ledger.sqlite"));
    const stamp = db.prepare("UPDATE transitions SET at = ? WHERE item_id = (SELECT id FROM items WHERE file = ?)");
    stamp.run("2026-12-19T00:00:00.000Z", "early.ts");
    stamp.run("2026-12-21T00:00:00.000Z", "late.ts");
    db.close();
    const d = collectReport({ stateDir, logDirs: [], now });
    expect(d.repos[0]).toMatchObject({ before: 103, after: 98, removed: 5 });
  });
});
