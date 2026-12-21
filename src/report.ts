import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileId } from "./harvest/harvest.js";
import type { ItemCtx } from "./item/flow.js";
import { Ledger } from "./ledger/ledger.js";

export interface Row {
  repo: string;
  file: string;
  state: string;
  code: string;
  reason: string;
  pr: string | undefined;
  provider: string | undefined;
  model: string | undefined;
  removed: number;
  /** The eslint rules or TypeScript codes that failed a lint park. */
  rules?: string[];
}

export interface RepoRow {
  repo: string;
  /** Strict-only total on the default branch before the first proven merge, from the harvested baselines; null if none. */
  before: number | null;
  after: number | null;
  removed: number;
  merged: number;
  waitingForYou: number;
  parked: number;
  queued: number;
  waitingForReset: number;
}

export interface ReportData {
  generatedAt: string;
  since: string | null;
  repos: RepoRow[];
  ratcheted: Row[];
  mergedUnproven: number;
  waiting: Row[];
  parked: Row[];
  sessions: number;
  costUsd: number;
  coveredUsd: number;
  providerWaits: number;
  crashRecoveries: number;
  resumes: number;
  nightCycles: number;
  heartbeats: number;
  nightErrors: number;
  heartbeatCheck: { status: "ok" | "stale" | "none"; ageMinutes: number | null };
  longestHeartbeatGapSeconds: number | null;
  attempted: number;
  triedThisRun: number;
  merged: number;
  parkedCount: number;
  waitingCount: number;
  queuedCount: number;
  skippedForks: string[];
  selfAssessment: string;
  /** Parked items that never reached the fixer. */
  triageParkedCount: number;
  /** Lint parks grouped by the rule that failed, most frequent first. */
  lintByRule: { rule: string; count: number }[];
  /** Usage cost over merged files that have a record; null when there are none. */
  costPerMergedUsd: number | null;
  /** Added plus removed lines per merged PR, over merged files that recorded it; null when none did. */
  avgLinesPerMerged: number | null;
}

export interface ReportInput {
  stateDir: string;
  /** Directories holding run logs (`*.jsonl`). */
  logDirs: string[];
  /** Only log events at or after this time are counted; the ledger and its baselines are always read whole. */
  since?: Date;
  now: Date;
}

interface LogEvent {
  event?: string;
  ts?: string;
  [k: string]: unknown;
}

function readLogs(dirs: string[], since: Date | undefined): LogEvent[] {
  const out: LogEvent[] = [];
  for (const dir of new Set(dirs)) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort((a, b) => a.localeCompare(b, "en"))) {
      if (/^queue|^report/.test(f)) continue;
      for (const l of readFileSync(join(dir, f), "utf8").split("\n")) {
        if (l.trim() === "") continue;
        try {
          const e = JSON.parse(l) as LogEvent;
          if (typeof e.event !== "string") continue;
          if (since && typeof e.ts === "string" && Date.parse(e.ts) < since.getTime()) continue;
          out.push(e);
        } catch {
          // a torn last line of an interrupted run is not an event
        }
      }
    }
  }
  return out;
}

const firstLine = (s: string | undefined, fallback: string): string => ((s ?? "").split("\n")[0] || fallback).slice(0, 220);

/** eslint rule names and TypeScript codes that failed, from a verify park's saved output. */
export function failedRules(text: string): string[] {
  const rules = new Set<string>();
  for (const line of text.split("\n")) {
    const lint = /^\s*\d+:\d+\s+error\s+.*?\s{2,}(\S+)\s*$/.exec(line);
    if (lint?.[1]) rules.add(lint[1]);
    const ts = /\berror (TS\d+)\b/.exec(line);
    if (ts?.[1]) rules.add(`tsc ${ts[1]}`);
  }
  return [...rules];
}

function readCtx(stateDir: string, repo: string, file: string): ItemCtx | undefined {
  const p = join(stateDir, "items", `${fileId(repo, file)}.json`);
  if (!existsSync(p)) return undefined;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as ItemCtx;
  } catch {
    return undefined;
  }
}

/** Every number comes from the ledger, the per-item records it points at, and the append-only run logs. */
export function collectReport(input: ReportInput): ReportData {
  const ledgerPath = join(input.stateDir, "ledger.sqlite");
  const mergedAt = new Map<number, string>();
  let baselines: { repo: string; total: number; at: string }[] = [];
  const entries = (() => {
    if (!existsSync(ledgerPath)) return [];
    const l = new Ledger(ledgerPath);
    try {
      baselines = l.baselines();
      const all = l.list();
      for (const e of all) if (e.state === "merged") mergedAt.set(e.id, l.history(e.id).filter((h) => h.to === "merged").at(-1)?.at ?? "");
      return all;
    } finally {
      l.close();
    }
  })();
  const logs = readLogs(input.logDirs, input.since);
  const everTried = new Set(readLogs(input.logDirs, undefined).filter((e) => e.event === "fixer.start").map((e) => String(e["fileId"])));
  const count = (name: string) => logs.filter((e) => e.event === name).length;

  const repos = new Map<string, RepoRow>();
  const ratcheted: Row[] = [];
  const waiting: Row[] = [];
  const parked: Row[] = [];
  let mergedUnproven = 0;
  let sessions = 0;
  let costUsd = 0;
  let coveredUsd = 0;
  let mergedCost = 0;
  let mergedWithCtx = 0;
  const mergedLines: number[] = [];
  const lintCounts = new Map<string, number>();

  // A repo's first and latest harvested strict-only totals, plus what proven merges removed outside that span: merges from
  // before the first harvest raise "before", merges since the latest one lower "after".
  const unmeasured = new Map<string, { early: number; late: number }>();
  const baselinesOf = (repo: string) => baselines.filter((b) => b.repo === repo);

  for (const e of entries) {
    const row =
      repos.get(e.repo) ?? { repo: e.repo, before: null, after: null, removed: 0, merged: 0, waitingForYou: 0, parked: 0, queued: 0, waitingForReset: 0 };
    repos.set(e.repo, row);
    const ctx = readCtx(input.stateDir, e.repo, e.file);
    if (ctx) {
      sessions += ctx.sessions?.length ?? 0;
      costUsd += ctx.costUsd ?? 0;
      coveredUsd += ctx.coveredUsd ?? 0;
    }
    const removed = ctx?.verify ? Math.max(0, ctx.verify.totalBefore - ctx.verify.totalAfter) : 0;
    const base: Row = {
      repo: e.repo,
      file: e.file,
      state: e.state,
      code: ctx?.stop?.code ?? (e.state === "parked" ? (everTried.has(fileId(e.repo, e.file)) || (ctx?.sessions?.length ?? 0) > 0 ? "fixer_failed" : "triage_parked") : e.state === "pr_for_human" ? "manual_review" : ""),
      reason: firstLine(ctx?.stop?.reason, e.state),
      pr: ctx?.prUrl,
      provider: ctx?.fixerProvider,
      model: ctx?.fixerModel,
      removed,
    };
    if (e.state === "merged") {
      row.merged += 1;
      if (ctx) {
        mergedWithCtx += 1;
        mergedCost += ctx.costUsd ?? 0;
        if (typeof ctx.linesChanged === "number") mergedLines.push(ctx.linesChanged);
      }
      if (ctx?.verify?.emitIdentical === true) {
        const mine = baselinesOf(e.repo);
        const u = unmeasured.get(e.repo) ?? { early: 0, late: 0 };
        unmeasured.set(e.repo, u);
        const at = mergedAt.get(e.id) ?? "";
        if (at < (mine[0]?.at ?? "")) u.early += removed;
        if (at >= (mine.at(-1)?.at ?? "")) u.late += removed;
        ratcheted.push(base);
      } else {
        mergedUnproven += 1;
      }
    } else if (["pr_for_human", "pr_open", "gate_pending", "pushed"].includes(e.state)) {
      row.waitingForYou += 1;
      waiting.push({ ...base, reason: `${base.code ? `${base.code}: ` : ""}${base.reason}` });
    } else if (e.state === "parked") {
      row.parked += 1;
      const rules = base.code === "strict_lint_conflict" ? failedRules(`${ctx?.lintOutput ?? ""}\n${ctx?.stop?.reason ?? ""}`) : [];
      for (const r of rules) lintCounts.set(r, (lintCounts.get(r) ?? 0) + 1);
      parked.push(rules.length > 0 ? { ...base, rules } : base);
    } else if (e.state === "waiting_for_reset") {
      row.waitingForReset += 1;
    } else {
      row.queued += 1;
    }
  }
  for (const r of repos.values()) {
    const mine = baselinesOf(r.repo);
    const first = mine[0];
    const latest = mine.at(-1);
    if (!first || !latest) continue;
    const u = unmeasured.get(r.repo) ?? { early: 0, late: 0 };
    r.before = first.total + u.early;
    r.after = Math.max(0, latest.total - u.late);
    r.removed = Math.max(0, r.before - r.after);
  }

  const rows = [...repos.values()].sort((a, b) => a.repo.localeCompare(b.repo, "en"));
  const merged = rows.reduce((n, r) => n + r.merged, 0);
  const before = rows.reduce((n, r) => n + (r.before ?? 0), 0);
  const removedTotal = rows.reduce((n, r) => n + r.removed, 0);
  const parkedCount = rows.reduce((n, r) => n + r.parked, 0);
  const waitingCount = rows.reduce((n, r) => n + r.waitingForYou + r.waitingForReset, 0);
  const queuedCount = rows.reduce((n, r) => n + r.queued, 0);
  const attempted = merged + parkedCount + waitingCount + queuedCount;
  const triedThisRun = new Set(logs.filter((e) => e.event === "fixer.start" && typeof e["fileId"] === "string").map((e) => String(e["fileId"]))).size;
  const pct = before > 0 ? Math.round((removedTotal / before) * 1000) / 10 : 0;
  const parkedN = parked.length;
  const verdict =
    merged === 0
      ? "no PR merged, so no progress to claim"
      : parkedN > merged
        ? "low yield: more items parked than merged, the parked reasons are the work list"
        : "steady yield, every merged file has proven identical emit";
  const selfAssessment = `Honest take: merged ${merged}, parked ${parkedCount}, waiting ${waitingCount}, still queued ${queuedCount} (tried ${triedThisRun} this run); ${removedTotal} of ${before} strict-only errors removed since the first night (${pct}%): ${verdict}.`;

  return {
    generatedAt: input.now.toISOString(),
    since: input.since?.toISOString() ?? null,
    repos: rows,
    ratcheted,
    mergedUnproven,
    waiting,
    parked,
    sessions,
    costUsd: Math.round(costUsd * 1e6) / 1e6,
    coveredUsd: Math.round(coveredUsd * 1e6) / 1e6,
    providerWaits: count("provider_wait"),
    crashRecoveries: logs.filter((e) => e.event === "run.recovered").reduce((n, e) => n + (Array.isArray(e["fileIds"]) ? e["fileIds"].length : 1), 0),
    resumes: count("workflow.resume"),
    nightCycles: count("night.state"),
    heartbeats: count("night.heartbeat"),
    nightErrors: count("night.error"),
    heartbeatCheck: (() => {
      const starts = logs.filter((e) => e.event === "night.start" && typeof e.ts === "string").map((e) => Date.parse(e.ts as string));
      const beats = logs.filter((e) => e.event === "night.heartbeat" && typeof e.ts === "string").map((e) => Date.parse(e.ts as string));
      const anchor = Math.max(...beats, ...(starts.length > 0 ? [Math.max(...starts)] : []));
      if (!Number.isFinite(anchor)) return { status: "none" as const, ageMinutes: null };
      const ageMinutes = Math.max(0, Math.floor((input.now.getTime() - anchor) / 60_000));
      return { status: ageMinutes > 20 ? "stale" as const : "ok" as const, ageMinutes };
    })(),
    longestHeartbeatGapSeconds: (() => {
      const starts = logs.filter((e) => e.event === "night.start" && typeof e.ts === "string").map((e) => Date.parse(e.ts as string));
      const ends = logs.filter((e) => e.event === "night.end" && typeof e.ts === "string").map((e) => Date.parse(e.ts as string));
      const beats = logs.filter((e) => e.event === "night.heartbeat" && typeof e.ts === "string").map((e) => Date.parse(e.ts as string));
      let longestMs = 0;
      for (let i = 0; i < starts.length; i += 1) {
        const start = starts[i] as number;
        const followingStart = starts[i + 1] ?? Number.POSITIVE_INFINITY;
        const end = ends.find((x) => x >= start && x < followingStart) ?? Math.min(input.now.getTime(), followingStart);
        const points = [start, ...beats.filter((x) => x >= start && x <= end).sort((a, b) => a - b), end];
        for (let j = 1; j < points.length; j += 1) longestMs = Math.max(longestMs, (points[j] as number) - (points[j - 1] as number));
      }
      return starts.length === 0 ? null : Math.round(longestMs / 100) / 10;
    })(),
    attempted,
    triedThisRun,
    merged,
    parkedCount,
    waitingCount,
    queuedCount,
    skippedForks: [...new Set(logs.filter((e) => e.event === "night.skip_fork").map((e) => String(e["repo"])))],
    selfAssessment,
    triageParkedCount: parked.filter((r) => r.code === "triage_parked").length,
    lintByRule: [...lintCounts].map(([rule, count]) => ({ rule, count })).sort((a, b) => b.count - a.count || a.rule.localeCompare(b.rule, "en")),
    costPerMergedUsd: mergedWithCtx > 0 ? Math.round((mergedCost / mergedWithCtx) * 1e6) / 1e6 : null,
    avgLinesPerMerged: mergedLines.length > 0 ? Math.round((mergedLines.reduce((a, b) => a + b, 0) / mergedLines.length) * 10) / 10 : null,
  };
}

const n = (x: number | null): string => (x === null ? "n/a" : String(x));
const usd = (x: number): string => `$${x.toFixed(2)}`;
const prLink = (r: Row): string => (r.pr ? `[PR](${r.pr})` : "no PR");

export function renderMarkdown(d: ReportData): string {
  const L: string[] = [];
  L.push(`# Morning report ${d.generatedAt.slice(0, 10)}`, "", `> ${d.selfAssessment}`, "");
  L.push("## At a glance", "", "| Repo | Strict errors before | after | Files ratcheted | Waiting for you | Parked | Queued | Waiting for reset |", "|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const r of d.repos) L.push(`| ${r.repo} | ${n(r.before)} | ${n(r.after)} | ${r.merged} | ${r.waitingForYou} | ${r.parked} | ${r.queued} | ${r.waitingForReset} |`);
  if (d.repos.length === 0) L.push("| (no items in the ledger) | | | | | | | |");
  L.push("", "## Files ratcheted (emit proven identical)", "");
  if (d.ratcheted.length === 0) L.push("None.");
  for (const r of d.ratcheted) L.push(`- \`${r.file}\` in ${r.repo}: ${r.removed} strict error${r.removed === 1 ? "" : "s"} removed, ${r.provider ?? "provider n/a"}/${r.model ?? "model n/a"}, ${prLink(r)}`);
  if (d.mergedUnproven > 0) L.push("", `${d.mergedUnproven} more merged without a recorded emit proof (merged by hand); they are not counted above.`);
  L.push("", "## PRs waiting for you", "");
  if (d.waiting.length === 0) L.push("None.");
  for (const r of d.waiting) L.push(`- \`${r.file}\` in ${r.repo} (${r.state}): ${r.reason}, ${r.provider ?? "provider n/a"}/${r.model ?? "model n/a"}, ${prLink(r)}`);
  L.push("", "## Parked items", "");
  if (d.parked.length === 0) L.push("None.");
  for (const r of d.parked) L.push(`- \`${r.file}\` in ${r.repo}: **${r.code || "fixer_failed"}**${r.rules ? ` (${r.rules.join(", ")})` : ""}: ${r.reason}, ${r.provider ?? "provider n/a"}/${r.model ?? "model n/a"}`);
  if (d.triageParkedCount > 0) L.push("", `${d.triageParkedCount} parked file${d.triageParkedCount === 1 ? " was" : "s were"} never attempted (\`triage_parked\`).`);
  if (d.lintByRule.length > 0) {
    L.push("", "### Lint parks by failing rule", "");
    for (const r of d.lintByRule) L.push(`- \`${r.rule}\`: ${r.count}`);
  }
  L.push("", "## Engine room", "");
  L.push(`- Tirion sessions: ${d.sessions}, usage ${usd(d.costUsd)} of which ${usd(d.coveredUsd)} covered by the plan`);
  L.push(`- Cost per merged file: ${d.costPerMergedUsd === null ? "n/a" : usd(d.costPerMergedUsd)}; average lines changed per merged PR: ${d.avgLinesPerMerged ?? "n/a"}`);
  L.push(`- Provider waits (usage limit or connection lost): ${d.providerWaits}`);
  L.push(`- Crash recoveries: ${d.crashRecoveries} stale runs taken back, ${d.resumes} workflows resumed from a checkpoint`);
  L.push(`- Night loop: ${d.nightCycles} cycles, ${d.nightErrors} errors`);
  L.push(`- Heartbeats: ${d.heartbeats}; longest gap ${d.longestHeartbeatGapSeconds === null ? "n/a" : `${d.longestHeartbeatGapSeconds}s`}`);
  L.push(`- Totals: merged ${d.merged} + parked ${d.parkedCount} + waiting ${d.waitingCount} + still queued ${d.queuedCount} = ${d.attempted} items`);
  if (d.skippedForks.length > 0) L.push(`- Forks skipped (no Sonar project key yet): ${d.skippedForks.join(", ")}`);
  L.push("", `_Source: ledger, per-item records and run logs${d.since ? ` since ${d.since}` : ""}. Generated ${d.generatedAt}._`, "");
  return L.join("\n");
}

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const CSS = `body{font:16px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;color:#1d2330}
h1{margin-bottom:.2rem}h2{margin-top:2rem;border-bottom:1px solid #d8dde6;padding-bottom:.2rem}
blockquote{margin:1rem 0;padding:.6rem 1rem;background:#eef3fb;border-left:4px solid #3b6fd4}
table{border-collapse:collapse;width:100%}th,td{padding:.4rem .6rem;border-bottom:1px solid #e3e7ee;text-align:right}
th:first-child,td:first-child{text-align:left}th{background:#f5f7fa}code{background:#f1f3f7;padding:0 .25rem;border-radius:3px}
.tag{display:inline-block;padding:0 .4rem;border-radius:3px;background:#fde8e8;color:#8a1c1c;font-size:.85em}
.ok{color:#17692f}.muted{color:#667085;font-size:.9em}li{margin:.3rem 0}`;

export function renderHtml(d: ReportData): string {
  const list = (rows: Row[], fn: (r: Row) => string): string => (rows.length === 0 ? "<p>None.</p>" : `<ul>${rows.map((r) => `<li>${fn(r)}</li>`).join("")}</ul>`);
  const link = (r: Row): string => (r.pr ? `<a href="${esc(r.pr)}">PR</a>` : "no PR");
  const table = d.repos
    .map((r) => `<tr><td>${esc(r.repo)}</td><td>${n(r.before)}</td><td class="ok">${n(r.after)}</td><td>${r.merged}</td><td>${r.waitingForYou}</td><td>${r.parked}</td><td>${r.queued}</td><td>${r.waitingForReset}</td></tr>`)
    .join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Morning report ${esc(d.generatedAt.slice(0, 10))}</title><style>${CSS}</style></head><body>
<h1>Morning report ${esc(d.generatedAt.slice(0, 10))}</h1>
<blockquote>${esc(d.selfAssessment)}</blockquote>
<h2>At a glance</h2>
<table><thead><tr><th>Repo</th><th>Strict errors before</th><th>after</th><th>Files ratcheted</th><th>Waiting for you</th><th>Parked</th><th>Queued</th><th>Waiting for reset</th></tr></thead><tbody>${table || '<tr><td colspan="8">No items in the ledger.</td></tr>'}</tbody></table>
<h2>Files ratcheted (emit proven identical)</h2>
${list(d.ratcheted, (r) => `<code>${esc(r.file)}</code> in ${esc(r.repo)}: ${r.removed} strict error${r.removed === 1 ? "" : "s"} removed, ${esc(r.provider ?? "provider n/a")}/${esc(r.model ?? "model n/a")}, ${link(r)}`)}
${d.mergedUnproven > 0 ? `<p class="muted">${d.mergedUnproven} more merged without a recorded emit proof (merged by hand); not counted above.</p>` : ""}
<h2>PRs waiting for you</h2>
${list(d.waiting, (r) => `<code>${esc(r.file)}</code> in ${esc(r.repo)} (${esc(r.state)}): ${esc(r.reason)}, ${esc(r.provider ?? "provider n/a")}/${esc(r.model ?? "model n/a")}, ${link(r)}`)}
<h2>Parked items</h2>
${list(d.parked, (r) => `<code>${esc(r.file)}</code> in ${esc(r.repo)}: <span class="tag">${esc(r.code || "fixer_failed")}</span>${r.rules ? ` <code>${esc(r.rules.join(", "))}</code>` : ""} ${esc(r.reason)}, ${esc(r.provider ?? "provider n/a")}/${esc(r.model ?? "model n/a")}`)}
${d.lintByRule.length > 0 ? `<h3>Lint parks by failing rule</h3><ul>${d.lintByRule.map((r) => `<li><code>${esc(r.rule)}</code>: ${r.count}</li>`).join("")}</ul>` : ""}
<h2>Engine room</h2>
<ul><li>Cost per merged file: ${d.costPerMergedUsd === null ? "n/a" : usd(d.costPerMergedUsd)}; average lines changed per merged PR: ${d.avgLinesPerMerged ?? "n/a"}</li><li>Tirion sessions: ${d.sessions}, usage ${usd(d.costUsd)}, of which ${usd(d.coveredUsd)} covered by the plan</li>
<li>Provider waits (usage limit or connection lost): ${d.providerWaits}</li>
<li>Crash recoveries: ${d.crashRecoveries} stale runs taken back, ${d.resumes} workflows resumed from a checkpoint</li>
<li>Night loop: ${d.nightCycles} cycles, ${d.nightErrors} errors</li>
  <li>Heartbeats: ${d.heartbeats}; longest gap ${d.longestHeartbeatGapSeconds === null ? "n/a" : `${d.longestHeartbeatGapSeconds}s`}</li>
  <li>Totals: merged ${d.merged} + parked ${d.parkedCount} + waiting ${d.waitingCount} + still queued ${d.queuedCount} = ${d.attempted} items</li>
${d.skippedForks.length > 0 ? `<li>Forks skipped (no Sonar project key yet): ${esc(d.skippedForks.join(", "))}</li>` : ""}</ul>
<p class="muted">Source: ledger, per-item records and run logs${d.since ? ` since ${esc(d.since)}` : ""}. Generated ${esc(d.generatedAt)}.</p>
</body></html>
`;
}

/** The report of everything in the state dir and the run logs; `since` limits only the log counts. */
export function reportNow(stateDir: string, runsDir: string, since: Date | undefined, now: Date): { md: string; html: string } {
  return writeReport(collectReport({ stateDir, logDirs: [join(stateDir, "logs"), runsDir], ...(since ? { since } : {}), now }), runsDir);
}

/** Writes `report-<stamp>.md` and `.html` into `dir`; returns both paths. */
export function writeReport(d: ReportData, dir: string): { md: string; html: string } {
  mkdirSync(dir, { recursive: true });
  const stamp = d.generatedAt.replace(/[:.]/g, "-");
  const md = join(dir, `report-${stamp}.md`);
  const html = join(dir, `report-${stamp}.html`);
  writeFileSync(md, renderMarkdown(d));
  writeFileSync(html, renderHtml(d));
  return { md, html };
}
