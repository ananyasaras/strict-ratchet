import type { CiState } from "./gh.js";
import type { GateStatus } from "./sonar.js";

export interface MergeInput {
  gate: GateStatus;
  ci: CiState;
  emitIdentical: boolean;
  onlyTargetFile: boolean;
  risky: boolean;
}

export interface MergeDecision {
  merge: boolean;
  reasons: string[];
}

/** Merge only if the gate is OK, CI is green, the change is types-only and the item is not risky. Else a human decides. */
export function decideMerge(i: MergeInput): MergeDecision {
  const reasons: string[] = [];
  if (i.gate !== "OK") reasons.push(`SonarQube gate ${i.gate}`);
  if (i.ci !== "green") reasons.push(`CI ${i.ci}`);
  if (!i.emitIdentical) reasons.push("emit changed");
  if (!i.onlyTargetFile) reasons.push("touches more than the target file");
  if (i.risky) reasons.push("risky item");
  return { merge: reasons.length === 0, reasons };
}
