// Builds runs/board.html, the morning board: a self-contained page filled from runs/*.jsonl and the newest
// runs/report-*.md into ui/board.template.html. A failure here is the caller's to log; it never fails the night.
// Merge times and diffs come from ui/prs.json when present (a cache written with `gh`); the page works without it.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** Returns the path of the board it wrote. `stateDir` is accepted for the caller's convenience; the data is in runs/. */
export function buildBoard({ stateDir, runsDir }) {
  void stateDir;
  const out = join(runsDir, "board.html");
  /* ---- morning report: the ledger's own verdict on every file ---- */
  const reports = existsSync(runsDir) ? readdirSync(runsDir).filter((f) => /^report-.*\.md$/.test(f)).sort() : [];
  if (reports.length === 0) throw new Error("No morning report in runs/. Run `node dist/cli.js report` first.");
  const reportName = reports.at(-1);
  const md = readFileSync(join(runsDir, reportName), "utf8");
  const section = (title) => (md.split(`\n## ${title}`)[1] ?? "").split("\n## ")[0];
  const bullets = (title) => section(title).split("\n").filter((l) => l.startsWith("- `"));
  const head = (l) => l.match(/^- `([^`]+)` in ([^\s:(]+)/);
  const pr = (l) => Number(l.match(/\/pull\/(\d+)/)?.[1]) || null;
  const modelOf = (l) => l.match(/(?:anthropic|chatgpt|openai|ollama)\/[\w.-]+/)?.[0] ?? null;

  const files = [];
  for (const l of bullets("Files ratcheted")) {
    const [, file, repo] = head(l) ?? [];
    if (!file) continue;
    files.push({ file, repo, state: "merged", errors: Number(l.match(/: (\d+) strict error/)?.[1] ?? 0), pr: pr(l), model: modelOf(l) });
  }
  for (const l of bullets("PRs waiting for you")) {
    const [, file, repo] = head(l) ?? [];
    if (!file) continue;
    const m = l.match(/\((\w+)\): (.*)$/);
    files.push({ file, repo, state: "waiting", reason: clean(m?.[2] ?? ""), pr: pr(l), model: modelOf(l) });
  }
  for (const l of bullets("Parked items")) {
    const [, file, repo] = head(l) ?? [];
    if (!file) continue;
    const m = l.match(/\*\*(\w+)\*\*(?: \([^)]*\))?: (.*)$/);
    files.push({ file, repo, state: "parked", code: m?.[1] ?? "fixer_failed", reason: clean(m?.[2] ?? ""), pr: pr(l), model: modelOf(l) });
  }
  function clean(s) {
    return s.replace(/, (?:provider n\/a\/model n\/a|(?:anthropic|chatgpt|openai|ollama)\/[\w.-]+).*$/, "").replace(/, no PR$/, "").trim();
  }
  const repos = section("At a glance").split("\n").filter((l) => /^\| [\w-]+\//.test(l)).map((l) => {
    const c = l.split("|").map((x) => x.trim());
    return { repo: c[1], before: +c[2], after: +c[3], merged: +c[4], waiting: +c[5], parked: +c[6], queued: +c[7] };
  });

  /* ---- run logs: what happened, when ---- */
  const key = (repo, file) => `${repo}:${file}`;
  const meta = new Map();
  const runs = [];
  const series = {};
  const triage = new Map();
  const keep = new Set(["fixer.start", "fixer.end", "fix.committed", "verify.result", "pr.ready", "sonar.gate", "pr.merged",
    "reconcile.merged", "run.recovered", "fixer.orphan_recovered", "workflow.resume", "item.stop", "night.heartbeat"]);
  for (const name of readdirSync(runsDir).filter((f) => f.endsWith(".jsonl")).sort()) {
    const events = [];
    let start = null, end = null, budget = null, finished = false;
    for (const line of readFileSync(join(runsDir, name), "utf8").split("\n")) {
      if (!line) continue;
      const e = JSON.parse(line);
      start ??= e.ts;
      end = e.ts;
      if (e.event === "night.start") budget = e.hours ?? null;
      if (e.event === "night.end") finished = true;
      if (e.event === "night.baseline") (series[e.repo] ??= []).push([Date.parse(e.ts), e.total]);
      if (e.event === "triage.decision") triage.set(e.fileId, e.reasons ?? []);
      if (e.event === "harvest.enqueued") meta.set(e.fileId, { repo: e.repo, file: e.file, errors: e.strictErrors });
      if (!keep.has(e.event)) continue;
      const x = { t: Date.parse(e.ts), e: e.event };
      for (const k of ["fileId", "fileIds", "ok", "reasons", "status", "pr", "kind", "reason", "attempt", "costUsd", "models", "gateElapsedMs", "totalBefore", "totalAfter", "pid", "errors"]) {
        if (e[k] !== undefined && e[k] !== null) x[k] = typeof e[k] === "string" ? e[k].slice(0, 160) : e[k];
      }
      events.push(x);
    }
    if (start) runs.push({ name, start: Date.parse(start), end: Date.parse(end), budget, finished, events });
  }
  const ids = new Map([...meta].map(([id, m]) => [key(m.repo, m.file), id]));
  for (const f of files) {
    f.id = ids.get(key(f.repo, f.file)) ?? null;
    f.errors ??= f.id ? meta.get(f.id).errors : null;
    f.attempted = f.id ? runs.some((r) => r.events.some((e) => e.e === "fixer.start" && e.fileId === f.id)) : true;
    if (f.id && triage.has(f.id)) f.triage = triage.get(f.id);
  }

  /* ---- merge times and diffs (cached by `gh`, see ui/prs.json; the page works without it) ---- */
  const cachePath = join(here, "prs.json");
  const prs = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, "utf8")) : {};
  for (const f of files) {
    const p = prs[`${f.repo}#${f.pr}`];
    if (!p) continue;
    if (p.mergedAt) f.mergedAt = Date.parse(p.mergedAt);
    if (p.diff) f.diff = p.diff.split("\n").slice(0, 160).join("\n");
  }

  const first = runs.length > 0 ? Math.min(...runs.map((r) => r.start)) : Date.now(), last = Date.parse(md.match(/Generated ([\dTZ:.-]+Z)/)?.[1] ?? new Date().toISOString());
  for (const r of repos) {
    const s = (series[r.repo] ??= []).sort((a, b) => a[0] - b[0]);
    const t0 = s[0]?.[0] ?? first;
    s.unshift([t0 - Math.max(6e5, (last - t0) * .03), r.before]);
    s.push([last, r.after]);
  }
  let longest = 0, gap = 0, beats = 0;
  for (const r of runs) {
    longest = Math.max(longest, r.end - r.start);
    let prev = r.start;
    for (const e of r.events) if (e.e === "night.heartbeat") { beats++; gap = Math.max(gap, e.t - prev); prev = e.t; }
  }
  const recovered = new Set(runs.flatMap((r) => r.events.filter((e) => e.e === "run.recovered").flatMap((e) => e.fileIds ?? []))).size;
  const models = [...new Set(files.map((f) => f.model).filter(Boolean))];
  const engine2 = { runs: runs.length, longest, gap, beats, recovered, models, first, last };
  const engine = Object.fromEntries([
    ["sessions", /Tirion sessions: (\d+)/], ["usage", /usage \$([\d.]+)/], ["recovered", /Crash recoveries: (\d+)/],
  ].map(([k, re]) => [k, Number(md.match(re)?.[1] ?? 0)]));
  const data = { series, engine2, report: reportName, generated: md.match(/Generated ([\dTZ:.-]+Z)/)?.[1] ?? null, repos, files, runs, engine,
    names: Object.fromEntries([...meta].map(([id, m]) => [id, m])) };
  const font = (f) => readFileSync(join(here, "fonts", f)).toString("base64");
  const html = readFileSync(join(here, "board.template.html"), "utf8")
    .replace("%%SANS%%", () => font("mona-sans.woff2"))
    .replace("%%MONO%%", () => font("geist-mono.woff2"))
    .replace("/*%%DATA%%*/null", () => JSON.stringify(data).replaceAll("<", "\\u003c"));
  writeFileSync(out, html);
  return out;
}
