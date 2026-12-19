// Fails when the number of strict-only TypeScript errors is above the committed baseline.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const dir = process.cwd();
const ts = createRequire(path.join(dir, "package.json"))("typescript");
const cfgPath = ts.findConfigFile(dir, ts.sys.fileExists, "tsconfig.json");
const raw = ts.readConfigFile(cfgPath, ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(raw.config, ts.sys, path.dirname(cfgPath));
const run = (extra) => {
  const o = { ...parsed.options, ...extra, noEmit: true, incremental: false, composite: false };
  delete o.declaration;
  delete o.declarationMap;
  delete o.emitDeclarationOnly;
  const p = ts.createProgram(parsed.fileNames, o);
  return ts.getPreEmitDiagnostics(p).filter((d) => d.file && !d.file.fileName.includes("node_modules"));
};
const key = (d) => `${d.file.fileName}|${d.code}|${ts.flattenDiagnosticMessageText(d.messageText, " ").replace(/'[^']*'/g, "''")}`;
const seen = new Map();
for (const d of run({})) seen.set(key(d), (seen.get(key(d)) || 0) + 1);
let only = 0;
for (const d of run({ strict: true })) {
  const n = seen.get(key(d)) || 0;
  if (n > 0) seen.set(key(d), n - 1);
  else only += 1;
}
const baseline = JSON.parse(fs.readFileSync(path.join(dir, ".github", "ratchet-baseline.json"), "utf8")).total;
console.log(`strict-only errors: ${only} (baseline ${baseline})`);
if (only > baseline) {
  console.error("Ratchet check failed: strict-only errors rose.");
  process.exit(1);
}
