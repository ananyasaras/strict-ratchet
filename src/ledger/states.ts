export const STATES = [
  "queued",
  "fixing",
  "patched",
  "pushed",
  "pr_open",
  "gate_pending",
  "merged",
  "pr_for_human",
  "parked",
  "waiting_for_reset",
] as const;

export type State = (typeof STATES)[number];

export const TRANSITIONS: Record<State, readonly State[]> = {
  queued: ["fixing", "parked", "pr_for_human"],
  fixing: ["patched", "parked", "waiting_for_reset"],
  patched: ["pushed", "parked"],
  pushed: ["pr_open", "parked"],
  pr_open: ["gate_pending", "pr_for_human", "parked", "merged"],
  gate_pending: ["merged", "pr_for_human", "parked", "fixing"],
  merged: [],
  pr_for_human: ["merged", "parked"],
  parked: ["queued", "merged"],
  waiting_for_reset: ["queued", "fixing"],
};

export function isState(value: string): value is State {
  return (STATES as readonly string[]).includes(value);
}
