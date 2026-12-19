import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Exec } from "./exec.js";
import type { StrictDiag } from "./harvest/harvest.js";
import type { SonarIssue } from "./sonar.js";

export const BANNED = ["any", "non-null assertion !", "as unknown as", "@ts-ignore", "@ts-expect-error"];

/** Scratch file the fixer redirects tsc output into (ignored by the change checks). */
export const TSC_OUT = ".ratchet-tsc.txt";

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
    "## Reproduce",
    "```sh",
    t.reproduceCommand,
    "```",
    "",
    "## Constraints",
    `- Banned: ${BANNED.map((b) => `\`${b}\``).join(", ")}.`,
    "- No runtime change: the transpiled JavaScript must stay identical. Use only type-level edits.",
    `- Edit only \`${t.file}\`, unless a type must move.`,
    "- Do not run git commit, git push or any network command.",
    `- Run the reproduce command exactly as written, with no pipes, no \`grep\`, no \`2>&1\` and no \`;\`/\`&&\`: piped or chained shell commands are refused in this headless run. Redirect to a file instead: \`${t.reproduceCommand} > ${TSC_OUT}\`, then read ${TSC_OUT} with your file-reading tool. Do not edit or commit ${TSC_OUT}.`,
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
  ];
}

export interface FixerResult {
  /** `connection_lost` is Tirion's exit 75: the provider was unreachable and the same command is safe to rerun. */
  status: "ok" | "usage_limit" | "failed" | "connection_lost";
  costUsd: number | undefined;
  /** ISO time the usage limit resets, when Tirion reported one. */
  resetAt: string | undefined;
  detail: string;
}

function findCost(v: unknown): number | undefined {
  if (v === null || typeof v !== "object") return undefined;
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === "number" && /cost/i.test(k)) return val;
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
