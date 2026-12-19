import { createWorkQueue, type WorkQueue } from "@future-agi/omega-core";
import type { HarvestItem } from "../harvest/harvest.js";

export const TRIAGE_KIND = "triage";

/** A durable (JSONL, fsync'd) queue; reopening the same file restores every item. */
export function openQueue(filePath: string): WorkQueue {
  return createWorkQueue({ filePath });
}

/** Idempotent on the stable file id, so re-harvesting never duplicates work. */
export function enqueueItem(queue: WorkQueue, item: HarvestItem): { id: string; deduped: boolean } {
  const { item: q, deduped } = queue.enqueue({
    idempotencyKey: item.fileId,
    kind: TRIAGE_KIND,
    payload: { ...item },
  });
  return { id: q.id, deduped };
}
