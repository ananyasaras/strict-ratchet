import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HarvestItem } from "../harvest/harvest.js";

export const MAX_ERRORS = 30;
/** Files with more errors than this (but not risky) are "unclear" and go to the model. */
export const UNCLEAR_ERRORS = 10;

export type Verdict = "fix" | "skip" | "risky" | "unclear";

export interface RuleResult {
  verdict: Verdict;
  reasons: string[];
}

export interface TriageContext {
  repoPath: string;
  emitDecoratorMetadata: boolean;
}

const VENDORED = /(^|\/)(node_modules|vendor|vendored|third_party|dist|generated|__generated__)\//;
const GENERATED_HEADER = /@generated|DO NOT EDIT|auto-?generated|code generated/i;

export function applyRules(item: HarvestItem, ctx: TriageContext, readSource = readFileSafe): RuleResult {
  const source = readSource(join(ctx.repoPath, item.file));
  const reasons: string[] = [];

  if (VENDORED.test(item.file)) reasons.push("vendored path");
  if (/\.generated\.[cm]?tsx?$/.test(item.file)) reasons.push("generated filename");
  if (GENERATED_HEADER.test(source.slice(0, 500))) reasons.push("generated header");
  if (reasons.length > 0) return { verdict: "skip", reasons };

  if (ctx.emitDecoratorMetadata && /^\s*@\w+/m.test(source)) reasons.push("emitDecoratorMetadata decorator");
  if (/\bconst\s+enum\b/.test(source)) reasons.push("const enum");
  if (item.file.endsWith(".d.ts")) reasons.push("public .d.ts API");
  if (item.strictErrors > MAX_ERRORS) reasons.push(`more than ${MAX_ERRORS} errors`);
  if (reasons.length > 0) return { verdict: "risky", reasons };

  if (item.strictErrors > UNCLEAR_ERRORS) return { verdict: "unclear", reasons: ["moderate error count"] };
  return { verdict: "fix", reasons: ["clean rule pass"] };
}

function readFileSafe(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
