/** One plain sentence per log event, for people. The JSONL stays the machine record. */

import { statSync } from "node:fs";

const str = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v));
const first = (v: unknown): string => str(v).split("\n")[0]?.slice(0, 160) ?? "";
const item = (e: Record<string, unknown>): string => (e["file"] ? str(e["file"]) : `item ${str(e["fileId"])}`);

/** " (N KB)" from the file on disk, or nothing when it cannot be read. */
function boardSize(p: unknown): string {
  if (typeof p !== "string") return "";
  try {
    return ` (${Math.max(1, Math.round(statSync(p).size / 1024))} KB)`;
  } catch {
    return "";
  }
}

const SENTENCES: Record<string, (e: Record<string, unknown>) => string> = {
  "night.start": (e) => `Night shift started for ${str(e["hours"])} hours, until ${str(e["until"])}, on ${Array.isArray(e["forks"]) ? e["forks"].join(", ") : "no forks"}.`,
  "night.end": (e) => `Night shift ended after ${str(e["cycles"])} cycles.`,
  "night.baseline": (e) => `${str(e["repo"])} starts with ${str(e["total"])} strict-only errors.`,
  "night.heartbeat": (e) => `Still running, ${Math.round(Number(e["left_ms"] ?? 0) / 60000)} minutes left.`,
  "night.state": (e) => `${str(e["repo"])} is ${str(e["state"])} after cycle ${str(e["cycle"])}.`,
  "night.skip_fork": (e) => `Skipped ${str(e["repo"])}: ${first(e["reason"])}.`,
  "night.error": (e) => `Error in ${str(e["repo"])} during ${str(e["step"])}: ${first(e["error"])}.`,
  "run.start": (e) => `Started working on ${str(e["repo"])}.`,
  "harvest.done": (e) => `Found ${str(e["items"])} files with strict-only errors in ${str(e["repo"])}.`,
  "triage.model_up": () => "The local triage model answered, so unclear files will be asked about.",
  "triage.model_down": () => "The local triage model is not running, so unclear files go straight to the fixer.",
  "fixer.start": (e) => `Fixer started on ${str(e["fileId"])} (attempt ${str(e["attempt"])}, ${str(e["errors"])} errors).`,
  "fixer.end": (e) => `Fixer finished on ${str(e["fileId"])} with status ${str(e["status"])}.`,
  "fixer.orphan_recovered": (e) => `Stopped a leftover fixer (pid ${str(e["pid"])}) on ${str(e["fileId"])} and reset its work.`,
  "fix.committed": (e) => `Saved the patch for ${str(e["fileId"])}.`,
  "verify.result": (e) => `Verification of ${str(e["fileId"])} ${e["ok"] === true ? "passed" : `failed: ${Array.isArray(e["reasons"]) ? e["reasons"].join("; ") : ""}`}.`,
  "git.push": (e) => `Pushed branch ${str(e["branch"])}.`,
  "pr.ready": (e) => `Pull request ${str(e["pr"])} is ready: ${str(e["url"])}.`,
  "sonar.gate": (e) => `SonarQube gate for pull request ${str(e["pr"])} is ${str(e["status"])}.`,
  "merge.decision": (e) => `${e["merge"] === true ? "Merging" : "Not merging"} ${str(e["fileId"])}${Array.isArray(e["reasons"]) && e["reasons"].length > 0 ? `: ${e["reasons"].join("; ")}` : ""}.`,
  "pr.merged": (e) => `Merged pull request ${str(e["pr"])}.`,
  "reconcile.merged": (e) => `Pull request ${str(e["pr"])} was merged (${str(e["how"])}).`,
  "reconcile.poll": (e) => `Checked pull request ${str(e["pr"])}: CI ${str(e["ci"])}, gate ${str(e["gate"])}.`,
  "run.recovered": (e) => `Took back work left by a dead run: ${Array.isArray(e["fileIds"]) ? e["fileIds"].join(", ") : ""}.`,
  "provider_wait": (e) => `Waiting for the model provider until ${str(e["resetAt"])}.`,
  "item.stop": (e) => `${item(e)} stopped as ${str(e["kind"])}: ${first(e["reason"])}`,
  "ledger.transition": (e) => `${str(e["fileId"])} moved from ${str(e["from"])} to ${str(e["to"])}.`,
  "item.requeued": (e) => `Put ${str(e["file"])} back in the queue.`,
  "night.report": (e) => `Morning report written to ${str(e["md"])}.`,
  "night.board": (e) => `Morning report written to ${str(e["path"])}${boardSize(e["path"])}.`,
};

export function sentence(event: string, data: Record<string, unknown>): string {
  const make = SENTENCES[event];
  if (make) return make(data);
  const detail = Object.entries(data)
    .filter(([k]) => k !== "ts" && k !== "event")
    .map(([k, v]) => `${k} ${first(v)}`)
    .join(", ");
  return `${event}${detail ? `: ${detail}` : ""}.`;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** Local date, time and zone, e.g. 2026-12-21 18:03:42 IST; UTC when the machine has no zone. */
export function localStamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${zoneName(d)}`;
}

function zoneName(d: Date): string {
  try {
    const part = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(d).find((p) => p.type === "timeZoneName")?.value;
    if (part) return part === "GMT" && d.getTimezoneOffset() === 0 && !process.env["TZ"] ? "UTC" : part;
  } catch {
    // fall through
  }
  return "UTC";
}

/** Heartbeats arrive every minute; the readable log keeps one every ten. */
export const HEARTBEAT_LOG_MS = 10 * 60_000;
