/* eslint-disable */
// @ts-nocheck
// Fails when the number of strict-only TypeScript errors is above the committed baseline.
// `--count` prints only the number: init-fork computes the baseline with this very script, so CI and baseline agree.
// Files under .github/ (this script included) and node_modules are never counted.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const dir = process.cwd();
const ts = createRequire(path.join(dir, "package.json"))("typescript");
const cfgPath = ts.findConfigFile(dir, ts.sys.fileExists, "tsconfig.json");
const raw = ts.readConfigFile(cfgPath, ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(raw.config, ts.sys, path.dirname(cfgPath));
const skip = (f) => /\/(node_modules|\.github)\//.test(f.replace(/\\/g, "/"));
const fileNames = parsed.fileNames.filter((f) => !skip(f));
const run = (extra) => {
  const o = { ...parsed.options, ...extra, noEmit: true, incremental: false, composite: false };
  delete o.declaration;
  delete o.declarationMap;
  delete o.emitDeclarationOnly;
  delete o.tsBuildInfoFile;
  const p = ts.createProgram(fileNames, o);
  return ts.getPreEmitDiagnostics(p).filter((d) => d.file && !skip(d.file.fileName));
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
if (process.argv.includes("--count")) {
  process.stdout.write(`${only}\n`);
} else {
  const baseline = JSON.parse(fs.readFileSync(path.join(dir, ".github", "ratchet-baseline.json"), "utf8")).total;
  process.stdout.write(`strict-only errors: ${only} (baseline ${baseline})\n`);
  if (only > baseline) {
    process.stderr.write("Ratchet check failed: strict-only errors rose.\n");
    process.exit(1);
  }
}
