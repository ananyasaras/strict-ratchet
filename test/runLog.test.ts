import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { defaultLogPath, renderMissingLogs, RunLog } from "../src/log/runLog.js";

describe("RunLog", () => {
  it("appends timestamped JSONL lines and never rewrites earlier ones", () => {
    const p = join(mkdtempSync(join(tmpdir(), "log-")), "nested", "r.jsonl");
    const t = ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:01.000Z"];
    let i = 0;
    const log = new RunLog(p, () => new Date(t[i++] ?? t[1] ?? ""));
    log.append("start", { repo: "x" });
    const first = readFileSync(p, "utf8");
    log.append("end");
    const all = readFileSync(p, "utf8");
    expect(all.startsWith(first)).toBe(true);
    const lines = all.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toEqual([
      { repo: "x", ts: t[0], event: "start" },
      { ts: t[1], event: "end" },
    ]);
  });

  it("appends across instances", () => {
    const p = join(mkdtempSync(join(tmpdir(), "log-")), "r.jsonl");
    new RunLog(p).append("a");
    new RunLog(p).append("b");
    expect(readFileSync(p, "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("event and ts cannot be overridden by data", () => {
    const p = join(mkdtempSync(join(tmpdir(), "log-")), "r.jsonl");
    const e = new RunLog(p).append("real", { event: "fake", ts: "fake" });
    expect(e.event).toBe("real");
    expect(e.ts).not.toBe("fake");
  });

  it("builds a filesystem-safe default path", () => {
    expect(defaultLogPath(new Date("2026-01-02T03:04:05.678Z"))).toBe("runs/2026-01-02T03-04-05-678Z.jsonl");
  });

  it("writes one sentence per event beside the JSONL, with heartbeats once per ten minutes", () => {
    const p = join(mkdtempSync(join(tmpdir(), "log-")), "r.jsonl");
    let t = Date.parse("2026-01-01T00:00:00Z");
    const log = new RunLog(p, () => new Date(t));
    log.append("fixer.start", { fileId: "abc", attempt: 0, errors: 3 });
    for (let i = 0; i < 12; i += 1) {
      t += 60_000;
      log.append("night.heartbeat", { left_ms: 3_600_000 });
    }
    log.append("something.new", { detail: "x" });
    const lines = readFileSync(p.replace(/\.jsonl$/, ".log"), "utf8").trim().split("\n");
    expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [A-Za-z0-9+:-]+ {2}Fixer started on abc \(attempt 0, 3 errors\)\.$/);
    expect(lines.filter((l) => l.includes("Still running"))).toHaveLength(2);
    expect(lines.at(-1)).toMatch(/something\.new: detail x\.$/);
    expect(readFileSync(p, "utf8").trim().split("\n")).toHaveLength(14);
  });

  it("writes no text twin for a log that is not .jsonl", () => {
    const log = new RunLog(join(mkdtempSync(join(tmpdir(), "log-")), "l"));
    log.append("a");
    expect(log.textPath).toBeUndefined();
  });

  it("renders a .log for every .jsonl that lacks one, and never touches a .jsonl or an existing .log", () => {
    const dir = mkdtempSync(join(tmpdir(), "render-"));
    const a = JSON.stringify({ event: "night.end", cycles: 2, ts: "2026-01-01T00:00:00.000Z" }) + "\nnot json\n";
    writeFileSync(join(dir, "a.jsonl"), a);
    writeFileSync(join(dir, "b.jsonl"), a);
    writeFileSync(join(dir, "b.log"), "mine\n");
    expect(renderMissingLogs(dir)).toEqual([join(dir, "a.log")]);
    expect(readFileSync(join(dir, "a.log"), "utf8")).toMatch(/Night shift ended after 2 cycles\.\n$/);
    expect(readFileSync(join(dir, "a.jsonl"), "utf8")).toBe(a);
    expect(readFileSync(join(dir, "b.log"), "utf8")).toBe("mine\n");
    expect(renderMissingLogs(dir)).toEqual([]);
    expect(renderMissingLogs(join(dir, "none"))).toEqual([]);
  });
});
