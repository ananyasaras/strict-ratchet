import { createOmega, agent } from "@future-agi/omega-sdk";
import { functionModel } from "@future-agi/omega-core/testing";
import type { HarvestItem } from "../harvest/harvest.js";
import type { RunLog } from "../log/runLog.js";

export type Outcome = "fix" | "skip" | "pr_for_human";

export interface TriageDecision {
  outcome: Outcome;
  reasons: string[];
}

export type Decide = (item: HarvestItem) => Promise<TriageDecision>;

export interface HandoffResult {
  decision: TriageDecision;
  /** True when the human-review route asked for approval and was held back. */
  approvalBlocked: boolean;
}

/**
 * Harvester -> Triage handoff through the real `omega_handoff` tool. Routing is deterministic (scripted functions, no
 * network); the one model answer, for unclear files, comes from the real Omega agent in triage/classifier.ts.
 * Triage hands risky items to the `human_review` route, which is gated by `handoffPolicies.requireApproval`;
 * the approval handler holds it back, so the item ends as a pr_for_human candidate.
 */
export function createHandoffRunner(decide: Decide, log: RunLog) {
  let current: HarvestItem | undefined;
  let decision: TriageDecision | undefined;
  let approvalBlocked = false;
  let harvesterSent = false;
  let triageSent = false;

  const harvesterModel = functionModel({
    id: "harvester-model",
    respond: () => {
      if (!current || harvesterSent) return "harvested";
      harvesterSent = true;
      log.append("handoff.request", { from: "harvester", to: "triage", fileId: current.fileId, repo: current.repo, file: current.file });
      return {
        toolCalls: [
          {
            id: "h1",
            name: "omega_handoff",
            arguments: { agent: "triage", reason: "new strict-only item", payload: { ...current } },
          },
        ],
      };
    },
  });

  const triageModel = functionModel({
    id: "triage-model",
    respond: async () => {
      if (!current || triageSent) return "triaged";
      triageSent = true;
      decision = await decide(current);
      log.append("triage.decision", { fileId: current.fileId, outcome: decision.outcome, reasons: decision.reasons });
      if (decision.outcome !== "pr_for_human") return "triaged";
      return {
        toolCalls: [
          {
            id: "t1",
            name: "omega_handoff",
            arguments: { agent: "human_review", reason: decision.reasons.join("; "), payload: { fileId: current.fileId } },
          },
        ],
      };
    },
  });

  const harvester = agent({
    id: "harvester",
    name: "Harvester",
    instructions: "Hand every harvested item to triage.",
    model: "harvester-model",
    tools: [],
    handoffs: ["triage"],
  });
  const triage = agent({
    id: "triage",
    name: "Triage",
    instructions: "Decide fix, skip, or human review.",
    model: "triage-model",
    tools: [],
    handoffs: ["human_review"],
    handoffPolicies: [{ toAgentId: "human_review", requireApproval: true, purpose: "risky strict fix" }],
  });
  const human = agent({ id: "human_review", name: "Human review", instructions: "Wait for a person.", model: "triage-model", tools: [] });

  const app = createOmega({ providers: [harvesterModel, triageModel], agents: [harvester, triage, human] });

  return async function run(item: HarvestItem): Promise<HandoffResult> {
    current = item;
    decision = undefined;
    approvalBlocked = false;
    harvesterSent = false;
    triageSent = false;
    await app.run("harvester", `triage ${item.fileId}`, {
      maxHandoffs: 2,
      approveHandoff: (req) => {
        approvalBlocked = true;
        log.append("handoff.approval", { from: req.fromAgentId, to: req.toAgentId, fileId: item.fileId, approved: false, reason: req.reason });
        return { approved: false, reason: req.reason, reviewerId: "policy" };
      },
    });
    current = undefined;
    if (!decision) throw new Error(`Triage never decided for ${item.fileId}`);
    return { decision, approvalBlocked };
  };
}
