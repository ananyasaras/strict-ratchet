import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultLogPath, RunLog } from "../src/log/runLog.js";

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
});
