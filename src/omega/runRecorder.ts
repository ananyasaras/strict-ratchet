import { agent } from "@future-agi/omega-sdk";
import { DurableRunController, InMemoryDurableRunStore, type DurableRunStore, type OmegaRuntime } from "@future-agi/omega-core";

const ITEM_AGENT = agent({
  id: "item-run",
  name: "Item run",
  instructions: "Bookkeeping record for one per-item workflow run.",
  model: "echo",
  tools: [],
}).spec;

/**
 * Durable run record per item workflow, on Omega's DurableRunController. The controller runs agents, not graphs,
 * so the workflow itself runs under AgentWorkflowRunner and the controller keeps the run's lifecycle record:
 * submit -> claim -> complete | fail | waitForInput.
 */
export class RunRecorder {
  private readonly controller: DurableRunController;
  private readonly workerId = `ratchet-${process.pid}`;

  constructor(runtime: OmegaRuntime, store: DurableRunStore = new InMemoryDurableRunStore()) {
    this.controller = new DurableRunController({ runtime, store });
  }

  async begin(fileId: string, attempt: number): Promise<string> {
    const rec = await this.controller.submit(ITEM_AGENT, { input: `item ${fileId} attempt ${attempt}` }, { metadata: { fileId, attempt } });
    await this.controller.claim(rec.id, { workerId: this.workerId, metadata: { fileId } });
    return rec.id;
  }

  /**
   * Stale-run recovery for the queue: a run still `running` (or left `queued`) by a worker that died is taken back
   * (the controller re-queues a `running` run idle for `staleAfterMs`), recorded as failed, and its item resumes from
   * its own checkpoint and journal. Returns the file ids of the runs recovered.
   */
  async recoverStale(staleAfterMs: number): Promise<string[]> {
    const fileIds: string[] = [];
    for (let guard = 0; guard < 1000; guard++) {
      const rec = await this.controller.claimNext({ recoverStaleAfterMs: staleAfterMs, workerId: this.workerId });
      if (!rec) break;
      const id = rec.metadata?.["fileId"];
      fileIds.push(typeof id === "string" ? id : rec.id);
      await this.controller.fail(rec.id, "worker died; the item resumes from its checkpoint");
    }
    return fileIds;
  }

  async finish(id: string, outcome: "done" | "failed" | "waiting", detail: string): Promise<void> {
    if (outcome === "failed") {
      await this.controller.fail(id, detail);
    } else if (outcome === "waiting") {
      await this.controller.pause(id, detail);
    } else {
      await this.controller.complete(id, {
        id,
        agentId: "item-run",
        sessionId: id,
        traceId: id,
        content: detail,
        messages: [],
        toolResults: [],
        learningItems: [],
        memoriesWritten: [],
        metadata: {},
      });
    }
  }
}
