import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { HEARTBEAT_LOG_MS, localStamp, sentence } from "./sentence.js";

export interface LogEntry {
  ts: string;
  event: string;
  [key: string]: unknown;
}

/** Append-only JSONL log, with a plain-sentence `.log` beside it. There is deliberately no edit or delete API. */
export class RunLog {
  /** The readable twin of a `.jsonl` log; not written for other extensions. */
  readonly textPath: string | undefined;
  private lastHeartbeatText = Number.NEGATIVE_INFINITY;

  constructor(
    readonly path: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    mkdirSync(dirname(path), { recursive: true });
    this.textPath = path.endsWith(".jsonl") ? `${path.slice(0, -".jsonl".length)}.log` : undefined;
  }

  append(event: string, data: Record<string, unknown> = {}): LogEntry {
    const entry: LogEntry = { ...data, ts: this.now().toISOString(), event };
    appendFileSync(this.path, JSON.stringify(entry) + "\n", { flag: "a" });
    this.appendText(entry);
    return entry;
  }

  private appendText(entry: LogEntry): void {
    if (!this.textPath) return;
    const at = new Date(entry.ts);
    if (entry.event === "night.heartbeat") {
      if (at.getTime() - this.lastHeartbeatText < HEARTBEAT_LOG_MS) return;
      this.lastHeartbeatText = at.getTime();
    }
    try {
      appendFileSync(this.textPath, `${localStamp(at)}  ${sentence(entry.event, entry)}\n`, { flag: "a" });
    } catch {
      // The readable log is a courtesy; the JSONL record is what counts.
    }
  }
}

export function defaultLogPath(now: Date = new Date(), dir = "runs"): string {
  return `${dir}/${now.toISOString().replace(/[:.]/g, "-")}.jsonl`;
}
