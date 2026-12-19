import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import type { Exec } from "./exec.js";
import { analyzeStrict } from "./harvest/harvest.js";

export interface BannedHit {
  pattern: string;
  line: string;
}

const BANNED_RES: [string, RegExp][] = [
  ["any", /\bany\b/],
  ["non-null !", /[\w)\]]!(?!=)/],
  ["as unknown as", /\bas\s+unknown\s+as\b/],
  ["@ts-ignore", /@ts-ignore/],
  ["@ts-expect-error", /@ts-expect-error/],
];

/** Scans only the added lines of a unified diff. Conservative: a hit in a string or comment still counts. */
export function scanBanned(diff: string): BannedHit[] {
  const hits: BannedHit[] = [];
  for (const raw of diff.split("\n")) {
    if (!raw.startsWith("+") || raw.startsWith("+++")) continue;
    const line = raw.slice(1);
    for (const [pattern, re] of BANNED_RES) {
      if (re.test(line)) hits.push({ pattern, line: line.trim() });
    }
  }
  return hits;
}

/** Emitted JS of one source text under the repo's options, with source maps off (they embed positions). */
export function emit(source: string, fileName: string, options: ts.CompilerOptions): string {
  const o: ts.CompilerOptions = { ...options, inlineSourceMap: false, sourceMap: false, inlineSources: false };
  return ts.transpileModule(source, { compilerOptions: o, fileName }).outputText;
}

export interface Snapshot {
  total: number;
  perFile: Record<string, number>;
}

export function snapshot(repoPath: string): Snapshot & { options: ts.CompilerOptions } {
  const a = analyzeStrict(repoPath);
  const perFile: Record<string, number> = {};
  for (const d of a.diags) perFile[d.file] = (perFile[d.file] ?? 0) + 1;
  return { total: a.diags.length, perFile, options: a.options };
}

export interface VerifyInput {
  worktree: string;
  file: string;
  before: Snapshot;
  /** File contents at the base commit. */
  originalSource: string;
  diff: string;
  changedFiles: string[];
  buildCmd: string[] | undefined;
  testCmd: string[] | undefined;
  exec: Exec;
}

export interface VerifyResult {
  ok: boolean;
  fileClean: boolean;
  totalBefore: number;
  totalAfter: number;
  elsewhereNotUp: boolean;
  buildOk: boolean;
  testsOk: boolean;
  bannedHits: BannedHit[];
  emitIdentical: boolean;
  onlyTargetFile: boolean;
  reasons: string[];
}

async function runCmd(exec: Exec, cmd: string[] | undefined, cwd: string): Promise<boolean> {
  if (!cmd || cmd.length === 0) return true;
  const [bin, ...args] = cmd;
  return (await exec(bin ?? "", args, { cwd, timeoutMs: 900_000 })).code === 0;
}

/** No model involved: every field is measured. */
export async function verify(v: VerifyInput): Promise<VerifyResult> {
  const after = snapshot(v.worktree);
  const fileClean = (after.perFile[v.file] ?? 0) === 0;
  const elsewhere = (s: Snapshot) => s.total - (s.perFile[v.file] ?? 0);
  const elsewhereNotUp = elsewhere(after) <= elsewhere(v.before);
  const bannedHits = scanBanned(v.diff);
  const now = readFileSync(join(v.worktree, v.file), "utf8");
  const emitIdentical = emit(v.originalSource, v.file, after.options) === emit(now, v.file, after.options);
  const onlyTargetFile = v.changedFiles.every((f) => f === v.file);
  const buildOk = await runCmd(v.exec, v.buildCmd, v.worktree);
  const testsOk = buildOk && (await runCmd(v.exec, v.testCmd, v.worktree));
  const reasons: string[] = [];
  if (!fileClean) reasons.push("file still has strict errors");
  if (!elsewhereNotUp) reasons.push("strict errors rose elsewhere");
  if (!buildOk) reasons.push("build failed");
  else if (!testsOk) reasons.push("tests failed");
  if (bannedHits.length > 0) reasons.push(`banned pattern: ${bannedHits.map((h) => h.pattern).join(", ")}`);
  if (!emitIdentical) reasons.push("transpiled JS differs");
  return {
    ok: reasons.length === 0,
    fileClean,
    totalBefore: v.before.total,
    totalAfter: after.total,
    elsewhereNotUp,
    buildOk,
    testsOk,
    bannedHits,
    emitIdentical,
    onlyTargetFile,
    reasons,
  };
}
