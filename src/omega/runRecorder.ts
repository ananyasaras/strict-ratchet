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

  constructor(runtime: OmegaRuntime, store: DurableRunStore = new InMemoryDurableRunStore()) {
    this.controller = new DurableRunController({ runtime, store });
  }

  async begin(fileId: string, attempt: number): Promise<string> {
    const rec = await this.controller.submit(ITEM_AGENT, { input: `item ${fileId} attempt ${attempt}` });
    await this.controller.claim(rec.id);
    return rec.id;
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
