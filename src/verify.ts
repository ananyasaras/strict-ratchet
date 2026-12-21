import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import type { Exec } from "./exec.js";
import { analyzeStrict } from "./harvest/harvest.js";

export interface BannedHit {
  pattern: string;
  line: string;
}

/** New-file line numbers (1-based) of the added lines in a unified diff. */
export function addedLineNumbers(diff: string): Set<number> {
  const out = new Set<number>();
  let n = 0;
  for (const raw of diff.split("\n")) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
    if (h) {
      n = Number(h[1]);
      continue;
    }
    if (raw.startsWith("+++") || raw.startsWith("---") || n === 0) continue;
    if (raw.startsWith("+")) out.add(n++);
    else if (!raw.startsWith("-")) n++;
  }
  return out;
}

/**
 * Banned patterns on the ADDED lines, found on the parsed file: non-null expressions (`x!`, `x!.y`),
 * `as unknown as`, `any`, and ts-ignore/ts-expect-error comments. Definite-assignment assertions on
 * declarations (`name!: T`) are not non-null expressions and stay allowed.
 */
export function scanBanned(diff: string, source: string, fileName = "f.ts"): BannedHit[] {
  const added = addedLineNumbers(diff);
  const lines = source.split("\n");
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, /\.tsx$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits: BannedHit[] = [];
  const hit = (pattern: string, pos: number) => {
    const line = sf.getLineAndCharacterOfPosition(pos).line + 1;
    if (added.has(line)) hits.push({ pattern, line: (lines[line - 1] ?? "").trim() });
  };
  const visit = (n: ts.Node): void => {
    if (ts.isNonNullExpression(n)) hit("non-null !", n.getEnd() - 1);
    else if (n.kind === ts.SyntaxKind.AnyKeyword) hit("any", n.getStart(sf));
    else if (ts.isAsExpression(n) && ts.isAsExpression(n.expression) && n.expression.type.kind === ts.SyntaxKind.UnknownKeyword) hit("as unknown as", n.getStart(sf));
    ts.forEachChild(n, visit);
  };
  visit(sf);
  for (const m of source.matchAll(/@ts-(ignore|expect-error)/g)) hit(`@ts-${m[1]}`, m.index ?? 0);
  return hits;
}

/** Emitted JS of one source text under the repo's options, with source maps off (they embed positions). */
export function emit(source: string, fileName: string, options: ts.CompilerOptions): string {
  const o: ts.CompilerOptions = { ...options, inlineSourceMap: false, sourceMap: false, inlineSources: false };
  return ts.transpileModule(source, { compilerOptions: o, fileName }).outputText;
}

/**
 * Strips redundant parentheses from emitted JS. `(expr) as T` and `<T>(expr)` keep their parentheses in the
 * emit, so a type-only edit that wraps an expression changes the bytes but not the program. Parentheses that
 * the grammar needs are put back by the compiler's own parenthesizer when the tree is printed.
 */
export function normalizeJs(js: string): string {
  const sf = ts.createSourceFile("emit.js", js, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  const result = ts.transform(sf, [
    (ctx) => {
      const visit = (n: ts.Node): ts.Node => (ts.isParenthesizedExpression(n) ? visit(n.expression) : ts.visitEachChild(n, visit, ctx));
      return (root) => ts.visitNode(root, visit) as ts.SourceFile;
    },
  ]);
  const out = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed }).printFile(result.transformed[0] as ts.SourceFile);
  result.dispose();
  return out;
}

/** True when two sources emit the same program (byte-identical, or identical once redundant parentheses go). */
export function sameEmit(a: string, b: string): boolean {
  return a === b || normalizeJs(a) === normalizeJs(b);
}

/** Unified diff of two texts, via `git diff --no-index`. Empty when equal. */
export async function unifiedDiff(exec: Exec, a: string, b: string, label: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "emit-"));
  try {
    writeFileSync(join(dir, "before.js"), a);
    writeFileSync(join(dir, "after.js"), b);
    const r = await exec("git", ["diff", "--no-index", "--no-color", "--", "before.js", "after.js"], { cwd: dir });
    return r.stdout.replace(/^diff --git .*\n(index .*\n)?/, "").replaceAll("a/before.js", `a/${label}`).replaceAll("b/after.js", `b/${label}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  /** The repo's own lint and typecheck, as its upstream CI runs them. */
  lintCmd?: string[] | undefined;
  typecheckCmd?: string[] | undefined;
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
  lintOk: boolean;
  /** Output of the failing lint or typecheck, tail only; empty when both pass. */
  lintOutput: string;
  /** Added `as <T>` assertions (discouraged). */
  assertions: number;
  emitIdentical: boolean;
  /** Unified diff of the emitted JS (before vs after) when it differs after normalisation; else empty. */
  emitDiff: string;
  onlyTargetFile: boolean;
  reasons: string[];
}

async function runCmd(exec: Exec, cmd: string[] | undefined, cwd: string): Promise<boolean> {
  if (!cmd || cmd.length === 0) return true;
  const [bin, ...args] = cmd;
  return (await exec(bin ?? "", args, { cwd, timeoutMs: 900_000 })).code === 0;
}

/** Runs a check and returns the end of its output when it fails. */
async function runCapture(exec: Exec, cmd: string[] | undefined, cwd: string): Promise<{ ok: boolean; out: string }> {
  if (!cmd || cmd.length === 0) return { ok: true, out: "" };
  const [bin, ...args] = cmd;
  const r = await exec(bin ?? "", args, { cwd, timeoutMs: 900_000 });
  if (r.code === 0) return { ok: true, out: "" };
  const lines = `${r.stdout}\n${r.stderr}`.split("\n").filter((l) => l.trim() !== "");
  return { ok: false, out: `$ ${cmd.join(" ")}\n${lines.slice(-40).join("\n").slice(-4000)}` };
}

/** Counts added `as <T>` type assertions (not `as const`, not import/export aliases). */
export function countAssertions(diff: string): number {
  let n = 0;
  for (const raw of diff.split("\n")) {
    if (!raw.startsWith("+") || raw.startsWith("+++")) continue;
    const line = raw.slice(1);
    if (/^\s*(import|export)\b.*\bas\s+\w+/.test(line) && !/=/.test(line)) continue;
    n += (line.match(/\bas\s+(?!const\b)[A-Za-z_{(<[]/g) ?? []).length;
  }
  return n;
}

/** No model involved: every field is measured. */
export async function verify(v: VerifyInput): Promise<VerifyResult> {
  const after = snapshot(v.worktree);
  const fileClean = (after.perFile[v.file] ?? 0) === 0;
  const elsewhere = (s: Snapshot) => s.total - (s.perFile[v.file] ?? 0);
  const elsewhereNotUp = elsewhere(after) <= elsewhere(v.before);
  const bannedHits = scanBanned(v.diff, readFileSync(join(v.worktree, v.file), "utf8"), v.file);
  const now = readFileSync(join(v.worktree, v.file), "utf8");
  const emitBefore = emit(v.originalSource, v.file, after.options);
  const emitAfter = emit(now, v.file, after.options);
  const emitIdentical = sameEmit(emitBefore, emitAfter);
  const emitDiff = emitIdentical ? "" : await unifiedDiff(v.exec, emitBefore, emitAfter, v.file);
  const onlyTargetFile = v.changedFiles.every((f) => f === v.file);
  const buildOk = await runCmd(v.exec, v.buildCmd, v.worktree);
  const testsOk = buildOk && (await runCmd(v.exec, v.testCmd, v.worktree));
  const typecheck = buildOk ? await runCapture(v.exec, v.typecheckCmd, v.worktree) : { ok: true, out: "" };
  const lint = buildOk ? await runCapture(v.exec, v.lintCmd, v.worktree) : { ok: true, out: "" };
  const lintOk = typecheck.ok && lint.ok;
  const lintOutput = [typecheck.out, lint.out].filter((x) => x !== "").join("\n\n");
  const reasons: string[] = [];
  if (!fileClean) reasons.push("file still has strict errors");
  // Only the target is committed, so a check that passed with other edits present proves nothing about the PR.
  if (!onlyTargetFile) reasons.push(`changed other files: ${v.changedFiles.filter((f) => f !== v.file).join(", ")}`);
  if (!elsewhereNotUp) reasons.push("strict errors rose elsewhere");
  if (!buildOk) reasons.push("build failed");
  else if (!testsOk) reasons.push("tests failed");
  if (bannedHits.length > 0) reasons.push(`banned pattern: ${bannedHits.map((h) => h.pattern).join(", ")}`);
  if (!lintOk) reasons.push("lint failed");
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
    lintOk,
    lintOutput,
    assertions: countAssertions(v.diff),
    emitIdentical,
    emitDiff,
    onlyTargetFile,
    reasons,
  };
}
