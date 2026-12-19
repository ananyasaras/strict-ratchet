import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { harvestRepo } from "../src/harvest/harvest.js";
import { Ledger } from "../src/ledger/ledger.js";
import { RunLog } from "../src/log/runLog.js";
import { openQueue } from "../src/omega/queue.js";
import { runTriagePipeline } from "../src/omega/pipeline.js";
import type { Classifier } from "../src/triage/classifier.js";
import { makeForks } from "./fixtures.js";

const EXPECTED: Record<string, [string, string]> = {
  "fork-a/a.ts": ["fix", "queued"],
  "fork-b/e.ts": ["pr_for_human", "pr_for_human"],
  "fork-b/gen.ts": ["skip", "parked"],
  "fork-b/types.d.ts": ["pr_for_human", "pr_for_human"],
  "fork-c/dec.ts": ["pr_for_human", "pr_for_human"],
  "fork-c/vendor/v.ts": ["skip", "parked"],
  "fork-a/b.ts": ["fix", "queued"],
  "fork-c/mid.ts": ["fix", "queued"],
  "fork-c/big.ts": ["pr_for_human", "pr_for_human"],
};

let cached: ReturnType<typeof runOnce> | undefined;
function run() {
  cached ??= runOnce();
  return cached;
}

async function runOnce() {
  const dir = mkdtempSync(join(tmpdir(), "pipe-"));
  const queuePath = join(dir, "queue.jsonl");
  const logPath = join(dir, "runs", "run.jsonl");
  const ledger = new Ledger();
  const prompts: string[] = [];
  const classifier: Classifier = {
    classify: async (p) => {
      prompts.push(p);
      return "fix";
    },
  };
  const results = makeForks().map((f) => harvestRepo(f.repo, f.path));
  const rows = await runTriagePipeline(results, { ledger, queue: openQueue(queuePath), log: new RunLog(logPath), classifier });
  return { rows, ledger, queuePath, logPath, prompts };
}

describe("M2 gate: 3-fork fixture set", () => {
  it("produces the right queue order and triage, matching the ledger", async () => {
    const { rows, ledger, prompts } = await run();
    expect(rows.map((r) => `${r.repo}/${r.file}`)).toEqual(Object.keys(EXPECTED));
    for (const r of rows) {
      const [outcome, state] = EXPECTED[`${r.repo}/${r.file}`] ?? [];
      expect(r.outcome, r.file).toBe(outcome);
      expect(r.approvalBlocked).toBe(outcome === "pr_for_human");
      const entry = ledger.list().find((l) => l.repo === r.repo && l.file === r.file);
      expect(entry?.state, r.file).toBe(state);
    }
    expect(ledger.list()).toHaveLength(9);
    expect(ledger.list("queued")).toHaveLength(3);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("mid.ts");
  });

  it("keeps a durable queue with every result", async () => {
    const { queuePath } = await run();
    const reopened = openQueue(queuePath);
    const done = reopened.list({ state: "done" });
    expect(done).toHaveLength(9);
    expect(reopened.list({ state: "queued" })).toHaveLength(0);
    expect(done.filter((d) => d.result?.outcome === "pr_for_human")).toHaveLength(4);
  });

  it("logs every handoff and decision as timestamped JSONL", async () => {
    const { logPath } = await run();
    const lines = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { ts: string; event: string });
    const count = (e: string) => lines.filter((l) => l.event === e).length;
    expect(count("harvest.enqueued")).toBe(9);
    expect(count("handoff.request")).toBe(9);
    expect(count("triage.decision")).toBe(9);
    expect(count("handoff.approval")).toBe(4);
    expect(count("ledger.transition")).toBe(6);
    for (const l of lines) expect(Number.isNaN(Date.parse(l.ts))).toBe(false);
  });

  it("is idempotent when harvest is repeated", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pipe2-"));
    const ledger = new Ledger();
    const queue = openQueue(join(dir, "q.jsonl"));
    const log = new RunLog(join(dir, "l.jsonl"));
    const classifier: Classifier = { classify: async () => "park" };
    const results = makeForks().slice(0, 1).map((f) => harvestRepo(f.repo, f.path));
    await runTriagePipeline(results, { ledger, queue, log, classifier });
    await runTriagePipeline(results, { ledger, queue, log, classifier });
    expect(ledger.list()).toHaveLength(2);
    expect(queue.size()).toBe(2);
  });
});
