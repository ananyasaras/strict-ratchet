import { createHash } from "node:crypto";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";

export interface HarvestItem {
  /** Stable id: sha256(repo name + relative path), first 12 hex chars. */
  fileId: string;
  repo: string;
  /** Path relative to the repo root, with forward slashes. */
  file: string;
  /** Errors that appear only when `strict` is on. */
  strictErrors: number;
  /** True when every strict-only error in the file is an implicit-any parameter (TS7006/TS7031). */
  implicitAny?: boolean;
  /** Most frequent strict-only error code in the file. */
  dominantCode?: number;
}

export interface HarvestResult {
  repo: string;
  repoPath: string;
  emitDecoratorMetadata: boolean;
  /** Ordered by fewest strict-only errors first, then by path. */
  items: HarvestItem[];
}

export function fileId(repo: string, file: string): string {
  return createHash("sha256").update(`${repo}:${file}`).digest("hex").slice(0, 12);
}

const STRICT_FLAGS: ts.CompilerOptions = {
  strict: true,
  noImplicitAny: true,
  strictNullChecks: true,
  strictFunctionTypes: true,
  strictBindCallApply: true,
  strictPropertyInitialization: true,
  noImplicitThis: true,
  useUnknownInCatchVariables: true,
  alwaysStrict: true,
};

function diagnose(fileNames: string[], options: ts.CompilerOptions): ts.Diagnostic[] {
  const o: ts.CompilerOptions = { ...options, noEmit: true, incremental: false, composite: false };
  delete o.declaration;
  delete o.declarationMap;
  delete o.emitDeclarationOnly;
  delete o.tsBuildInfoFile;
  const program = ts.createProgram(fileNames, o);
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => d.file !== undefined && !d.file.fileName.includes("/node_modules/"));
}

function diagKey(d: ts.Diagnostic): string {
  const msg = ts.flattenDiagnosticMessageText(d.messageText, " ").replace(/'[^']*'/g, "''");
  return `${d.file?.fileName ?? ""}|${d.code}|${msg}`;
}

/** Strict-only diagnostics: (errors with strict on) minus (errors under the repo's own config), as a multiset. */
export function strictOnlyDiagnostics(strict: ts.Diagnostic[], base: ts.Diagnostic[]): ts.Diagnostic[] {
  const seen = new Map<string, number>();
  for (const d of base) seen.set(diagKey(d), (seen.get(diagKey(d)) ?? 0) + 1);
  const only: ts.Diagnostic[] = [];
  for (const d of strict) {
    const k = diagKey(d);
    const n = seen.get(k) ?? 0;
    if (n > 0) seen.set(k, n - 1);
    else only.push(d);
  }
  return only;
}

export interface StrictDiag {
  file: string;
  line: number;
  code: number;
  message: string;
}

export interface Analysis {
  root: string;
  options: ts.CompilerOptions;
  diags: StrictDiag[];
}

/** Strict-only diagnostics with positions, relative to the repo root. */
export function analyzeStrict(repoPath: string): Analysis {
  const { root, parsed, only } = computeOnly(repoPath);
  const diags = only.map((d) => {
    const sf = d.file;
    const line = sf && d.start !== undefined ? sf.getLineAndCharacterOfPosition(d.start).line + 1 : 0;
    return {
      file: relative(root, sf?.fileName ?? "").split("\\").join("/"),
      line,
      code: d.code,
      message: ts.flattenDiagnosticMessageText(d.messageText, " "),
    };
  });
  return { root, options: parsed.options, diags };
}

function computeOnly(repoPath: string): { root: string; parsed: ts.ParsedCommandLine; only: ts.Diagnostic[] } {
  const root = resolve(repoPath);
  const cfgPath = ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json");
  if (!cfgPath) throw new Error(`No tsconfig.json under ${root}`);
  const raw = ts.readConfigFile(cfgPath, ts.sys.readFile);
  if (raw.error) throw new Error(ts.flattenDiagnosticMessageText(raw.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(raw.config, ts.sys, dirname(cfgPath));

  const base = diagnose(parsed.fileNames, parsed.options);
  const strict = diagnose(parsed.fileNames, { ...parsed.options, ...STRICT_FLAGS });
  return { root, parsed, only: strictOnlyDiagnostics(strict, base) };
}

export function harvestRepo(repo: string, repoPath: string): HarvestResult {
  const { root, parsed, only } = computeOnly(repoPath);

  const counts = new Map<string, number>();
  for (const d of only) {
    const rel = relative(root, d.file?.fileName ?? "").split("\\").join("/");
    counts.set(rel, (counts.get(rel) ?? 0) + 1);
  }
  const other = new Set<string>();
  for (const d of only) if (d.code !== 7006 && d.code !== 7031) other.add(relative(root, d.file?.fileName ?? "").split("\\").join("/"));
  const codes = new Map<string, Map<number, number>>();
  for (const d of only) {
    const rel = relative(root, d.file?.fileName ?? "").split("\\").join("/");
    const m = codes.get(rel) ?? new Map<number, number>();
    m.set(d.code, (m.get(d.code) ?? 0) + 1);
    codes.set(rel, m);
  }
  const dominant = (file: string): number | undefined => [...(codes.get(file) ?? [])].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
  const items = [...counts.entries()]
    .map(([file, strictErrors]) => ({ fileId: fileId(repo, file), repo, file, strictErrors, implicitAny: !other.has(file), ...(dominant(file) !== undefined ? { dominantCode: dominant(file) as number } : {}) }))
    .sort((a, b) => a.strictErrors - b.strictErrors || a.file.localeCompare(b.file));
  return { repo, repoPath: root, emitDecoratorMetadata: parsed.options.emitDecoratorMetadata === true, items };
}

/** Tests and integration fixtures rank after production sources. */
export function isTestPath(file: string): boolean {
  return /(?:(?:^|\/)(?:__[a-z]+__|tests?|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$)/.test(file);
}

/** 0 = implicit-any only, 1 = TS2564-dominant, 2 = single error, 3 = the rest. */
export function itemRank(i: Pick<HarvestItem, "implicitAny" | "dominantCode" | "strictErrors">): number {
  if (i.implicitAny === true) return 0;
  if (i.dominantCode === 2564) return 1;
  return i.strictErrors === 1 ? 2 : 3;
}

/** Merges several harvests into one queue order: src before tests, implicit-any-only files first, then fewest errors, then repo, then path. */
export function mergeQueue(results: HarvestResult[]): HarvestItem[] {
  return results
    .flatMap((r) => r.items)
    .sort((a, b) => Number(isTestPath(a.file)) - Number(isTestPath(b.file)) || itemRank(a) - itemRank(b) || a.strictErrors - b.strictErrors || a.repo.localeCompare(b.repo) || a.file.localeCompare(b.file));
}
