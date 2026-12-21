// Turns the night log (JSON lines on stdin) into short readable lines for the demo recording.
import { createInterface } from "node:readline";

const SKIP = /^(harvest\.enqueued|triage\.|night\.heartbeat)/;
const FIELDS = ["repo", "fileId", "file", "step", "attempt", "pr", "url", "ci", "gate", "status", "state", "ok", "reasons", "reason", "total", "totalBefore", "totalAfter", "until"];

for await (const line of createInterface({ input: process.stdin })) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    continue;
  }
  if (SKIP.test(entry.event)) continue;
  const details = FIELDS.filter((key) => entry[key] !== undefined && entry[key] !== null)
    .map((key) => `${key}=${String(entry[key]).split("\n")[0].slice(0, 100)}`)
    .join(" ");
  console.log(`${String(entry.ts).slice(11, 19)}  ${entry.event}  ${details}`);
}
