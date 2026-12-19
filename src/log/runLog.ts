import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface LogEntry {
  ts: string;
  event: string;
  [key: string]: unknown;
}

/** Append-only JSONL log. There is deliberately no edit or delete API. */
export class RunLog {
  constructor(
    readonly path: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    mkdirSync(dirname(path), { recursive: true });
  }

  append(event: string, data: Record<string, unknown> = {}): LogEntry {
    const entry: LogEntry = { ...data, ts: this.now().toISOString(), event };
    appendFileSync(this.path, JSON.stringify(entry) + "\n", { flag: "a" });
    return entry;
  }
}

export function defaultLogPath(now: Date = new Date(), dir = "runs"): string {
  return `${dir}/${now.toISOString().replace(/[:.]/g, "-")}.jsonl`;
}
