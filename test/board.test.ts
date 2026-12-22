import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildBoard } from "../ui/board.mjs";

const REPORT = [
  "# Morning report 2026-12-21",
  "",
  "## At a glance",
  "",
  "| Repo | Strict errors before | after | Files ratcheted | Waiting for you | Parked | Queued | Waiting for reset |",
  "|---|---:|---:|---:|---:|---:|---:|---:|",
  "| me/fork | 10 | 9 | 1 | 0 | 1 | 0 | 0 |",
  "",
  "## Files ratcheted (emit proven identical)",
  "",
  "- `a.ts` in me/fork: 1 strict error removed, chatgpt/gpt-6-luna, [PR](https://github.com/me/fork/pull/3)",
  "",
  "## PRs waiting for you",
  "",
  "None.",
  "",
  "## Parked items",
  "",
  "- `b.ts` in me/fork: **emit_changed**: verify failed: transpiled JS differs, chatgpt/gpt-6-luna",
  "",
  "_Source: x. Generated 2026-12-21T18:00:00.000Z._",
  "",
].join("\n");

describe("board", () => {
  it("fills the template from the newest report and the run logs, into runs/board.html", () => {
    const runsDir = mkdtempSync(join(tmpdir(), "board-"));
    writeFileSync(join(runsDir, "report-2026-12-21T18-00-00-000Z.md"), REPORT);
    const events = [
      { event: "night.start", hours: 1, ts: "2026-12-21T17:00:00.000Z" },
      { event: "night.baseline", repo: "me/fork", total: 10, ts: "2026-12-21T17:00:01.000Z" },
      { event: "harvest.enqueued", fileId: "abc", repo: "me/fork", file: "a.ts", strictErrors: 1, ts: "2026-12-21T17:00:02.000Z" },
      { event: "fixer.start", fileId: "abc", attempt: 0, ts: "2026-12-21T17:00:03.000Z" },
      { event: "night.end", ts: "2026-12-21T18:00:00.000Z" },
    ];
    writeFileSync(join(runsDir, "2026-12-21T17-00-00-000Z.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const out = buildBoard({ stateDir: join(runsDir, "state"), runsDir });
    expect(out).toBe(join(runsDir, "board.html"));
    const html = readFileSync(out, "utf8");
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("a.ts");
    expect(html).toContain("emit_changed");
    expect(html).not.toContain("%%DATA%%");
    expect(html).not.toContain("%%SANS%%");
  });

  it("throws without a morning report, which the night loop logs and survives", () => {
    const runsDir = mkdtempSync(join(tmpdir(), "board-"));
    mkdirSync(runsDir, { recursive: true });
    expect(() => buildBoard({ stateDir: runsDir, runsDir })).toThrow(/morning report/);
  });

  it("survives report lines that match no pattern", () => {
    const runsDir = mkdtempSync(join(tmpdir(), "board-"));
    const odd = REPORT.replace("**emit_changed**:", "**emit_changed** (a, b):") + "- `c.ts` in me/fork: nothing familiar\n- not a file line\n- `d.ts` without a repo\n";
    writeFileSync(join(runsDir, "report-2026-12-21T18-00-00-000Z.md"), odd.replace("## Parked items\n", "## Parked items\n\n- `c.ts` in me/fork: junk\n"));
    expect(readFileSync(buildBoard({ stateDir: runsDir, runsDir }), "utf8")).toContain("emit_changed");
  });

  it("builds from the real runs/ folder and its newest report", () => {
    const real = join(import.meta.dirname, "..", "runs");
    const reports = existsSync(real) ? readdirSync(real).filter((f) => /^report-.*\.md$/.test(f)).sort() : [];
    if (reports.length === 0) return;
    const runsDir = mkdtempSync(join(tmpdir(), "board-"));
    for (const f of [...reports, ...readdirSync(real).filter((f) => f.endsWith(".jsonl"))]) copyFileSync(join(real, f), join(runsDir, f));
    const html = readFileSync(buildBoard({ stateDir: runsDir, runsDir }), "utf8");
    expect(html.length).toBeGreaterThan(100_000);
    expect(html).not.toContain("%%DATA%%");
  });
});
