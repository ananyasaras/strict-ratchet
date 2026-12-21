// Builds runs/board.html: one column per outcome, one card per file, from the same data as the morning report.
// Needs `npm run build` first (it reads dist/). A failure here is the caller's to log; it never fails the night.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { collectReport } from "../dist/report.js";

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const card = (r, tag) =>
  `<li><code>${esc(r.file)}</code><br><span class="muted">${esc(r.repo)}</span>${tag ? `<br><span class="tag">${esc(tag)}</span>` : ""}${r.pr ? ` <a href="${esc(r.pr)}">PR</a>` : ""}${r.reason ? `<br><span class="muted">${esc(r.reason)}</span>` : ""}</li>`;

const column = (title, rows, tag) => `<section><h2>${esc(title)} <span class="count">${rows.length}</span></h2><ul>${rows.map((r) => card(r, tag?.(r))).join("") || '<li class="muted">None.</li>'}</ul></section>`;

/** Returns the path of the board it wrote. */
export function buildBoard({ stateDir, runsDir, now = new Date() }) {
  const d = collectReport({ stateDir, logDirs: [join(stateDir, "logs"), runsDir], now });
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>strict-ratchet board</title><style>
body{font:15px/1.4 system-ui,sans-serif;margin:1.5rem;color:#1d2330}h1{margin:0 0 .3rem}.board{display:grid;grid-template-columns:repeat(auto-fit,minmax(20rem,1fr));gap:1rem;margin-top:1rem}
section{background:#f5f7fa;border-radius:8px;padding:.8rem}h2{font-size:1.05rem;margin:.1rem 0 .6rem}.count{background:#3b6fd4;color:#fff;border-radius:10px;padding:0 .5rem;font-size:.8rem}
ul{list-style:none;margin:0;padding:0}li{background:#fff;border:1px solid #e3e7ee;border-radius:6px;padding:.5rem .6rem;margin:.4rem 0;word-break:break-word}
.muted{color:#667085;font-size:.85em}.tag{background:#fde8e8;color:#8a1c1c;border-radius:3px;padding:0 .35rem;font-size:.8em}</style></head><body>
<h1>strict-ratchet board</h1><p class="muted">${esc(d.selfAssessment)}</p>
<div class="board">${column("Merged", d.ratcheted)}${column("Waiting for you", d.waiting, (r) => r.state)}${column("Parked", d.parked, (r) => r.code)}</div>
<p class="muted">Generated ${esc(d.generatedAt)}.</p></body></html>
`;
  const out = join(runsDir, "board.html");
  writeFileSync(out, html);
  return out;
}
