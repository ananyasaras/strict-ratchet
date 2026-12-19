import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Exec } from "./exec.js";
import type { StrictDiag } from "./harvest/harvest.js";
import type { SonarIssue } from "./sonar.js";

export const BANNED = ["any", "non-null assertion !", "as unknown as", "@ts-ignore", "@ts-expect-error"];

/** Scratch file the fixer redirects tsc output into (ignored by the change checks). */
export const TSC_OUT = ".ratchet-tsc.txt";

/** Per-file check Tirion runs; lives in the item worktree, never committed. */
export const CHECK_SCRIPT = ".ratchet-check.sh";
export const CHECK_CMD = `sh ${CHECK_SCRIPT}`;

/**
 * Exit 0 iff `file` has no strict error. Other files' errors are ignored. Exit 2 when tsc produced no
 * diagnostics but failed (the check itself is broken), so a crash is never read as a pass.
 */
export function checkScript(file: string): string {
  const q = `'${file.replace(/'/g, `'\\''`)}('`;
  return [
    "#!/bin/sh",
    `npx --no-install tsc --noEmit --strict --pretty false -p tsconfig.json > ${TSC_OUT} 2>&1`,
    "rc=$?",
    `if grep -F ${q} ${TSC_OUT}; then exit 1; fi`,
    `if [ "$rc" -ne 0 ] && { ! grep -q 'error TS' ${TSC_OUT} || grep -qE '^(error TS|tsconfig[^(]*\\()' ${TSC_OUT}; }; then echo 'tsc failed without file diagnostics, or tsconfig is broken' >&2; exit 2; fi`,
    "exit 0",
    "",
  ].join("\n");
}

/** Writes the check into the worktree and lists it in the repo's info/exclude so it is never committed. */
export async function installCheck(exec: Exec, worktree: string, file: string): Promise<void> {
  writeFileSync(join(worktree, CHECK_SCRIPT), checkScript(file));
  const r = await exec("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: worktree });
  if (r.code !== 0) throw new Error(`git rev-parse failed: ${r.stderr.trim()}`);
  const path = resolve(worktree, r.stdout.trim());
  mkdirSync(dirname(path), { recursive: true });
  const have = existsSync(path) ? readFileSync(path, "utf8") : "";
  const missing = [CHECK_SCRIPT, TSC_OUT].filter((l) => !have.split("\n").includes(l));
  if (missing.length > 0) appendFileSync(path, `${have === "" || have.endsWith("\n") ? "" : "\n"}${missing.join("\n")}\n`);
}

export interface TaskInput {
  file: string;
  diags: StrictDiag[];
  reproduceCommand: string;
  sonarIssues?: SonarIssue[];
}

export function buildTask(t: TaskInput): string {
  const lines = [
    `# Make ${t.file} strict-clean`,
    "",
    `File: \`${t.file}\``,
    "",
    "## Errors (only these appear when `strict` is on)",
    ...t.diags.map((d) => `- line ${d.line}: TS${d.code} ${d.message}`),
    "",
    "## Check (run this exact command, nothing else)",
    "```sh",
    t.reproduceCommand,
    "```",
    `It exits 0 only when \`${t.file}\` has no strict errors, and prints this file's remaining errors otherwise. The repository has hundreds of strict errors in OTHER files: they are expected, must be ignored and must not be fixed. Only this file counts. Full tsc output is in ${TSC_OUT}.`,
    "",
    "## Constraints",
    `- Banned: ${BANNED.map((b) => `\`${b}\``).join(", ")}.`,
    "- No runtime change: the transpiled JavaScript must stay identical. Use only type-level edits.",
    `- Edit only \`${t.file}\`, unless a type must move.`,
    "- Do not run git commit, git push or any network command.",
    `- Run the check exactly as written: no pipes, no \`grep\`, no \`2>&1\`, no \`;\`/\`&&\` (piped or chained shell commands are refused in this headless run). If the check command itself is refused, run \`npx tsc --noEmit --strict -p tsconfig.json > ${TSC_OUT}\` and read ${TSC_OUT}, looking only at \`${t.file}\`.`,
    `- Do not edit or commit ${CHECK_SCRIPT} or ${TSC_OUT}.`,
  ];
  if (t.sonarIssues && t.sonarIssues.length > 0) {
    lines.push("", "## SonarQube found these new issues on the previous attempt. Fix them too.");
    for (const i of t.sonarIssues) lines.push(`- ${i.file}:${i.line ?? "?"} [${i.rule}] ${i.message}`);
  }
  return lines.join("\n") + "\n";
}

export function writeTask(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Exact headless launch. No --allow-network; Tirion never pushes. */
export function tirionArgs(taskPath: string, worktree: string): string[] {
  return [
    "-p", `@${taskPath}`,
    "--cd", worktree,
    "--access", "workspace",
    "--prompt-permission-mode", "fail-on-ask",
    "--format", "result-json",
    "--timeout", "900",
    "--no-memory-auto-save",
  ];
}

export interface FixerResult {
  /** `connection_lost` is Tirion's exit 75: the provider was unreachable and the same command is safe to rerun. */
  status: "ok" | "usage_limit" | "failed" | "connection_lost";
  /** Tirion session id (sess_...), when the output names one. */
  sessionId?: string | undefined;
  costUsd: number | undefined;
  /** ISO time the usage limit resets, when Tirion reported one. */
  resetAt: string | undefined;
  detail: string;
}

function findCost(v: unknown): number | undefined {
  if (v === null || typeof v !== "object") return undefined;
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === "number" && /cost|usd/i.test(k)) return val;
    const nested = findCost(val);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

const LIMIT = /usage limit|limit reached|rate.?limit|quota|resets? (at|in)/i;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?/;

/** The last `n` non-empty lines of `s`, capped at `max` chars from the end. */
export function tail(s: string, n = 12, max = 1200): string {
  const t = s.split("\n").filter((l) => l.trim() !== "").slice(-n).join("\n");
  return t.length > max ? t.slice(t.length - max) : t;
}

/** Everything needed to see why a run failed: exit code, outcome, usage, and the END of stdout and stderr. */
export function failureDetail(code: number, body: Record<string, unknown>, stdout: string, stderr: string): string {
  const outcome = (body["outcome"] as { status?: string } | undefined)?.status;
  const parts = [`exit ${code}`];
  if (outcome) parts.push(`outcome: ${outcome}`);
  if (typeof body["error"] === "string" && body["error"]) parts.push(`error: ${tail(body["error"], 6, 600)}`);
  if (body["usage"] !== undefined) parts.push(`usage: ${JSON.stringify(body["usage"]).slice(0, 300)}`);
  if (stderr.trim()) parts.push(`stderr tail:\n${tail(stderr)}`);
  if (stdout.trim()) parts.push(`stdout tail:\n${tail(stdout)}`);
  return parts.join("\n");
}

export function parseTirionResult(code: number, stdout: string, stderr: string): FixerResult {
  const r = parseCore(code, stdout, stderr);
  const sessionId = /sess_[0-9a-f]+/.exec(`${stdout}\n${stderr}`)?.[0];
  return sessionId ? { ...r, sessionId } : r;
}

function parseCore(code: number, stdout: string, stderr: string): FixerResult {
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    body = {};
  }
  const error = typeof body["error"] === "string" ? body["error"] : "";
  const text = `${error}\n${stderr}`;
  const costUsd = findCost(body["usage"]);
  const status = (body["outcome"] as { status?: string } | undefined)?.status;
  if (code === 75) return { status: "connection_lost", costUsd, resetAt: undefined, detail: failureDetail(code, body, stdout, stderr) };
  if (LIMIT.test(text)) {
    const resetKey = ["reset_at", "resets_at", "resetAt"].map((k) => body[k]).find((v) => typeof v === "string");
    const reset = (typeof resetKey === "string" ? resetKey : undefined) ?? ISO.exec(text)?.[0];
    return { status: "usage_limit", costUsd, resetAt: reset, detail: text.trim().slice(0, 300) };
  }
  if (code === 0 && status !== "failed") return { status: "ok", costUsd, resetAt: undefined, detail: status ?? "" };
  return { status: "failed", costUsd, resetAt: undefined, detail: failureDetail(code, body, stdout, stderr) };
}

export class TirionLauncher {
  constructor(
    private readonly exec: Exec,
    private readonly bin = process.env["TIRION_BIN"] ?? "tirion",
  ) {}

  async run(taskPath: string, worktree: string): Promise<FixerResult> {
    let res: FixerResult | undefined;
    // Exit 75 means the provider was unreachable and the same command is safe to rerun.
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await this.exec(this.bin, tirionArgs(taskPath, worktree), { cwd: worktree, timeoutMs: 960_000 });
      res = parseTirionResult(r.code, r.stdout, r.stderr);
      if (res.status !== "connection_lost") break;
    }
    return res as FixerResult;
  }
}
