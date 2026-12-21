import type { WorkQueue } from "@future-agi/omega-core";
import { mergeQueue, type HarvestItem, type HarvestResult } from "../harvest/harvest.js";
import type { Ledger } from "../ledger/ledger.js";
import type { RunLog } from "../log/runLog.js";
import type { Classifier } from "../triage/classifier.js";
import { applyRules } from "../triage/rules.js";
import { createHandoffRunner, type TriageDecision } from "./handoff.js";
import { enqueueItem, TRIAGE_KIND } from "./queue.js";

export interface PipelineDeps {
  ledger: Ledger;
  queue: WorkQueue;
  log: RunLog;
  classifier: Classifier;
}

export interface PipelineRow {
  fileId: string;
  repo: string;
  file: string;
  strictErrors: number;
  outcome: TriageDecision["outcome"];
  reasons: string[];
  approvalBlocked: boolean;
}

/** Harvest results -> ledger(queued) + durable queue -> Harvester/Triage handoff -> ledger transition -> run log. */
export async function runTriagePipeline(results: HarvestResult[], deps: PipelineDeps): Promise<PipelineRow[]> {
  const { ledger, queue, log, classifier } = deps;
  const ctxByRepo = new Map(results.map((r) => [r.repo, r]));

  // 1. Enqueue in order: ledger commit first, then the queue, then the log.
  for (const item of mergeQueue(results)) {
    const known = ledger.list().some((l) => l.repo === item.repo && l.file === item.file);
    if (!known) ledger.enqueue(item.repo, item.file);
    const { deduped } = enqueueItem(queue, item);
    log.append("harvest.enqueued", { fileId: item.fileId, repo: item.repo, file: item.file, strictErrors: item.strictErrors, deduped });
  }

  const decide = async (item: HarvestItem): Promise<TriageDecision> => {
    const res = ctxByRepo.get(item.repo);
    if (!res) throw new Error(`Unknown repo ${item.repo}`);
    const rules = applyRules(item, res);
    if (rules.verdict === "skip") return { outcome: "skip", reasons: rules.reasons };
    if (rules.verdict === "risky") return { outcome: "pr_for_human", reasons: rules.reasons };
    if (rules.verdict === "fix") return { outcome: "fix", reasons: rules.reasons };
    const answer = await classifier.classify(`File ${item.file} has ${item.strictErrors} strict-only TypeScript errors. Fix automatically or park?`);
    const raw = classifier.lastRaw?.();
    return { outcome: answer === "fix" ? "fix" : "skip", reasons: [`model: ${answer}`, ...(raw === undefined ? [] : [`raw: ${raw.slice(0, 300)}`])] };
  };
  const handoff = createHandoffRunner(decide, log);

  // 2. Drain the queue.
  const rows: PipelineRow[] = [];
  for (;;) {
    const leased = queue.lease("triage-worker", { kind: TRIAGE_KIND });
    if (!leased) break;
    const p = leased.item.payload as unknown as HarvestItem;
    const { decision, approvalBlocked } = await handoff(p);
    const entry = ledger.list().find((l) => l.repo === p.repo && l.file === p.file);
    if (!entry) throw new Error(`Ledger has no item for ${p.repo}/${p.file}`);
    // Ledger commit happens before the queue completion and the log line. Items already past `queued` stay put.
    if (entry.state !== "queued") {
      // already handled in an earlier run
    } else if (decision.outcome === "skip") {
      ledger.transition(entry.id, "parked");
      log.append("ledger.transition", { fileId: p.fileId, from: "queued", to: "parked" });
    } else if (decision.outcome === "pr_for_human") {
      ledger.transition(entry.id, "pr_for_human");
      log.append("ledger.transition", { fileId: p.fileId, from: "queued", to: "pr_for_human" });
    }
    queue.complete(leased.leaseId, { result: { outcome: decision.outcome, reasons: decision.reasons } });
    rows.push({ ...p, outcome: decision.outcome, reasons: decision.reasons, approvalBlocked });
  }
  return rows;
}
