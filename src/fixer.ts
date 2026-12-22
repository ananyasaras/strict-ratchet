import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
  /** The file already holds the previous attempt's change; `diags` are the errors of the original. */
  retry?: boolean;
  sonarIssues?: SonarIssue[];
  /** Unified diff of the emitted JS when the previous attempt changed it. */
  emitDiff?: string;
  /** Output of the repo's own lint/typecheck when the previous attempt failed it. */
  lintOutput?: string;
  /** Offending added lines (pattern: line) from a banned-pattern verdict. */
  bannedLines?: string[];
}

export function buildTask(t: TaskInput): string {
  const lines = [
    `# Make ${t.file} strict-clean`,
    "",
    `File: \`${t.file}\``,
    "",
    "## Errors (only these appear when `strict` is on)",
    ...(t.retry ? ["These are the errors of the original file. Your previous change is already in the file: revise it."] : []),
    ...t.diags.map((d) => `- line ${d.line}: TS${d.code} ${d.message}`),
    "",
    "## Check (run this exact command, nothing else)",
    "```sh",
    t.reproduceCommand,
    "```",
    `It exits 0 only when \`${t.file}\` has no strict errors, and prints this file's remaining errors otherwise. The repository has hundreds of strict errors in OTHER files: they are expected, must be ignored and must not be fixed. Only this file counts. Full tsc output is in ${TSC_OUT}. Run only the exact command above; if permission is denied, stop and report it rather than substituting another command.`,
    "",
    "## Constraints",
    `- Banned: ${BANNED.map((b) => `\`${b}\``).join(", ")}.`,
    "- No runtime change: the transpiled JavaScript must stay identical. Every edit must be erased by the compiler: type annotations, type arguments, type declarations and `as <T>`. Adding `??`, `||`, `?.`, default values, `if` guards or early returns changes the JavaScript and is rejected.",
    "- Prefer annotating the declaration an error comes from over `as <T>`. Assertions are counted, and one that is unnecessary without `strict` fails the repo's own lint (`@typescript-eslint/no-unnecessary-type-assertion`). If a plain `as number` is flagged, assert the containing object to a type whose member is required, e.g. `(point as Required<typeof point>).offset`.",
    "- Errors must not appear in other files: do not make optional members of exported types required, or otherwise change what callers must pass.",
    `- Edit only \`${t.file}\`. A change to any other file is rejected.`,
    "- Do not run git commit, git push or any network command.",
    `- Run the check exactly as written: no pipes, no \`grep\`, no \`2>&1\`, no \`;\`/\`&&\` (piped or chained shell commands are refused in this headless run). If the exact check command is denied, stop and report the denial; do not run \`npx tsc --noEmit --strict -p tsconfig.json > ${TSC_OUT}\` and read ${TSC_OUT}, looking only at \`${t.file}\`.`,
    `- Do not edit or commit ${CHECK_SCRIPT} or ${TSC_OUT}.`,
  ];
  if (t.sonarIssues && t.sonarIssues.length > 0) {
    lines.push("", "## SonarQube found these new issues on the previous attempt. Fix them too.");
    for (const i of t.sonarIssues) lines.push(`- ${i.file}:${i.line ?? "?"} [${i.rule}] ${i.message}`);
  }
  if (t.bannedLines && t.bannedLines.length > 0) {
    lines.push(
      "",
      "## Your previous change used a banned pattern",
      ...t.bannedLines.map((l) => `- ${l}`),
      "Replace non-null `!` with a type-only edit: a corrected annotation or an assertion to a specific type. For a TS2564 uninitialized property, use `name!: T`. Never use `any`, `as unknown as`, `@ts-ignore` or `@ts-expect-error`.",
    );
  }
  if (t.lintOutput) {
    lines.push(
      "",
      "## The repository's own lint/typecheck failed on your previous change",
      "The repo lints with `strict` OFF, so an assertion that changes nothing without strict is rejected. Replace each flagged one with a type-only edit (see Constraints), not with a default value or a check. Fix these and keep the file strict-clean:",
      "```",
      t.lintOutput.trimEnd(),
      "```",
    );
  }
  if (t.emitDiff) {
    lines.push(
      "",
      "## Your previous change altered the emitted JavaScript",
      "The emitted JS must be byte-identical to the original. Your change altered it (diff of the transpiled output, original first):",
      "```diff",
      t.emitDiff.trimEnd(),
      "```",
      "Fix types only: no change that alters the emitted code.",
    );
  }
  return lines.join("\n") + "\n";
}

export function writeTask(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export const FIXER_BASE_MODEL = "claude-sonnet-5-5";
export const FIXER_EFFORT = "high";
export const NESTED_TIRION_MESSAGE = "run this from a normal terminal, not inside a Tirion session";

/** Session markers set by the Tirion host; never launch a nested headless worker from that environment. */
export const TIRION_SESSION_MARKERS = [
  "TIRION_SHELL_EXECUTION_LINEAGE",
  "TIRION_SANDBOX",
  "TIRION_SANDBOX_FACTS",
  "TIRION_SANDBOX_LINEAGE",
  "TIRION_SANDBOX_NETWORK",
] as const;

export function inTirionSession(env: Record<string, string | undefined>): boolean {
  return TIRION_SESSION_MARKERS.some((key) => Boolean(env[key]));
}

/** Exact headless launch. No --allow-network; Tirion never pushes. */
export function tirionArgs(taskPath: string, worktree: string, providerProfile: string): string[] {
  if (providerProfile.trim() === "" || /\s/.test(providerProfile)) throw new Error("a valid Tirion Provider profile is required");
  return [
    "-p", `@${taskPath}`,
    "--cd", worktree,
    "--access", "workspace",
    "--prompt-permission-mode", "fail-on-ask",
    "--format", "result-json",
    "--timeout", "900",
    "--no-memory-auto-save",
    "--build-provider-profile", providerProfile,
    "--build-base-model", FIXER_BASE_MODEL,
    "--reasoning-effort", FIXER_EFFORT,
  ];
}

export interface FixerResult {
  /** `connection_lost` is Tirion's exit 75: the provider was unreachable and the same command is safe to rerun. */
  status: "ok" | "usage_limit" | "failed" | "connection_lost" | "environment_error";
  /** Tirion session id (sess_...), when the output names one. */
  sessionId?: string | undefined;
  /** Requested and served model names reported by Tirion for observability. */
  models?: string[] | undefined;
  reasoningEffort?: string[] | undefined;
  costUsd: number | undefined;
  costMicros?: number | undefined;
  coveredUsd?: number | undefined;
  coveredMicros?: number | undefined;
  /** ISO time the usage limit resets, when Tirion reported one. */
  resetAt: string | undefined;
  detail: string;
}

export interface Cost {
  /** Dollars billed or estimated for the run (micros / 1e6). */
  costUsd: number | undefined;
  costMicros: number | undefined;
  /** Dollars covered by the subscription (micros / 1e6). */
  coveredUsd: number | undefined;
  coveredMicros: number | undefined;
}

const MICROS = /usd_micros$/;
/** Price-list entries, not what the run cost. */
const PRICE = /per_mtok|reference|price|pricing/;

/**
 * Sums `*_usd_micros` fields of the run's own usage. Never reads the reference price list (`*_per_mtok`).
 * An object that has such fields is taken as it is (its parent's total), so nothing is counted twice.
 * Fields naming the subscription or "covered" go to the covered bucket, the rest to the cost bucket.
 */
function sumMicros(v: unknown, acc: { cost?: number; covered?: number }): void {
  if (v === null || typeof v !== "object") return;
  if (Array.isArray(v)) {
    for (const x of v) sumMicros(x, acc);
    return;
  }
  const own = Object.entries(v).filter(([k, x]) => typeof x === "number" && MICROS.test(k) && !PRICE.test(k));
  if (own.length > 0) {
    const covered = own.filter(([k]) => /subscription|covered/i.test(k));
    const rest = own.filter(([k]) => !/subscription|covered/i.test(k));
    // Prefer the explicit total over its parts, and the provider's number over a local estimate.
    const pick = (es: [string, unknown][]): number | undefined => {
      if (es.length === 0) return undefined;
      const best = es.find(([k]) => /^(total|actual|billed|cost)/.test(k)) ?? es.find(([k]) => !/estimate/.test(k)) ?? es[0];
      return best?.[1] as number;
    };
    const c = pick(covered);
    const r = pick(rest);
    if (c !== undefined) acc.covered = (acc.covered ?? 0) + c;
    if (r !== undefined) acc.cost = (acc.cost ?? 0) + r;
    return;
  }
  for (const [k, x] of Object.entries(v)) if (!PRICE.test(k)) sumMicros(x, acc);
}

/** Legacy dollar-valued fields (`cost_usd`, `total_cost`). */
function findDollars(v: unknown): number | undefined {
  if (v === null || typeof v !== "object") return undefined;
  for (const [k, val] of Object.entries(v)) {
    if (PRICE.test(k) || MICROS.test(k)) continue;
    if (typeof val === "number" && /cost|usd/i.test(k)) return val;
    const nested = findDollars(val);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

export function parseCost(usage: unknown): Cost {
  const acc: { cost?: number; covered?: number } = {};
  sumMicros(usage, acc);
  const dollars = findDollars(usage);
  const costUsd = acc.cost !== undefined ? acc.cost / 1_000_000 : dollars;
  return {
    costUsd,
    costMicros: acc.cost !== undefined ? acc.cost : dollars !== undefined ? Math.round(dollars * 1_000_000) : undefined,
    coveredUsd: acc.covered !== undefined ? acc.covered / 1_000_000 : undefined,
    coveredMicros: acc.covered,
  };
}

const LIMIT = /usage limit|limit reached|rate.?limit|quota|resets? (at|in)/i;
const ENV_PROVIDER_FAILURE = /read-only file system|sandbox|authentication|unauthori[sz]ed|\bauth\b|unknown model|model.{0,30}(not found|unavailable)|connection|network|temporarily unavailable/i;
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
  if (body["usage"] !== undefined) parts.push(`usage: ${JSON.stringify(body["usage"]).slice(0, 1500)}`);
  if (stderr.trim()) parts.push(`stderr tail:\n${tail(stderr)}`);
  if (stdout.trim()) parts.push(`stdout tail:\n${tail(stdout)}`);
  return parts.join("\n");
}

export function parseTirionResult(code: number, stdout: string, stderr: string): FixerResult {
  const r = { ...parseCore(code, stdout, stderr), ...parseCost(parseBody(stdout)["usage"]) };
  const sessionId = /sess_[0-9a-f]+/.exec(`${stdout}\n${stderr}`)?.[0];
  const models = [...new Set([...stdout.matchAll(/"(?:requested|served)_model":"([^"]+)"/g)].map((m) => m[1] as string))];
  const efforts = [...new Set([...stdout.matchAll(/"reasoning_effort":"([^"]+)"/g)].map((m) => m[1] as string))];
  return { ...r, ...(efforts.length > 0 ? { reasoningEffort: efforts } : {}), ...(sessionId ? { sessionId } : {}), ...(models.length > 0 ? { models } : {}) };
}

function parseBody(stdout: string): Record<string, unknown> {
  try {
    return JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return {};
  }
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
  const cost = parseCost(body["usage"]);
  const { costUsd } = cost;
  const status = (body["outcome"] as { status?: string } | undefined)?.status;
  if (code === 75) return { status: "connection_lost", costUsd, resetAt: undefined, detail: failureDetail(code, body, stdout, stderr) };
  if (LIMIT.test(text)) {
    const resetKey = ["reset_at", "resets_at", "resetAt"].map((k) => body[k]).find((v) => typeof v === "string");
    const reset = (typeof resetKey === "string" ? resetKey : undefined) ?? ISO.exec(text)?.[0];
    return { status: "usage_limit", costUsd, resetAt: reset, detail: text.trim().slice(0, 300) };
  }
  if (code === 0 && status !== "failed") return { status: "ok", costUsd, resetAt: undefined, detail: status ?? "" };
  return { status: ENV_PROVIDER_FAILURE.test(text) ? "environment_error" : "failed", costUsd, resetAt: undefined, detail: failureDetail(code, body, stdout, stderr) };
}

export async function preflightTirion(env: Record<string, string | undefined>, launcher: TirionLauncher): Promise<void> {
  if (inTirionSession(env)) throw new Error(`detected an active Tirion session; ${NESTED_TIRION_MESSAGE}`);
  try {
    await launcher.preflight();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Tirion preflight failed: ${detail}`, { cause: error });
  }
}

export type OrphanKiller = (pid: number, taskPath: string) => Promise<void>;

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

async function killOrphanProcessGroup(pid: number, taskPath: string): Promise<void> {
  if (process.platform !== "linux") throw new Error("cannot verify an orphan Tirion worker outside Linux; refusing to resume");
  let command: string | undefined;
  try {
    command = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    if (!processGroupExists(pid)) return;
  }
  if (command !== undefined && !command.includes(taskPath)) throw new Error(`orphan PID ${pid} no longer matches task ${taskPath}; refusing to resume`);
  try {
    process.kill(-pid, "SIGTERM");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return;
    throw error;
  }
  for (let attempt = 0; attempt < 20 && processGroupExists(pid); attempt++) await new Promise<void>((resolve) => setTimeout(resolve, 100));
  if (processGroupExists(pid)) process.kill(-pid, "SIGKILL");
  for (let attempt = 0; attempt < 20 && processGroupExists(pid); attempt++) await new Promise<void>((resolve) => setTimeout(resolve, 100));
  if (processGroupExists(pid)) throw new Error(`orphan Tirion worker process group ${pid} did not exit; refusing to resume`);
}

export class TirionLauncher {
  constructor(
    private readonly exec: Exec,
    readonly providerProfile: string,
    private readonly bin = process.env["TIRION_BIN"] ?? "tirion",
    private readonly killOrphan: OrphanKiller = killOrphanProcessGroup,
  ) {
    if (providerProfile.trim() === "" || /\s/.test(providerProfile)) throw new Error("a valid Tirion Provider profile is required");
  }

  async preflight(): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "ratchet-preflight-"));
    const taskPath = join(dir, "preflight.md");
    try {
      writeFileSync(taskPath, "Reply with exactly OK. Do not use tools or modify files.\n");
      const result = await this.exec(this.bin, tirionArgs(taskPath, dir, this.providerProfile), { cwd: dir, timeoutMs: 120_000 });
      const r = parseTirionResult(result.code, result.stdout, result.stderr);
      if (r.status !== "ok") throw new Error(r.detail || `Tirion preflight status: ${r.status}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async stopOrphan(taskPath: string): Promise<number | undefined> {
    const pidPath = `${taskPath}.pid`;
    if (!existsSync(pidPath)) return undefined;
    let record: unknown;
    try {
      record = JSON.parse(readFileSync(pidPath, "utf8")) as unknown;
    } catch (error) {
      throw new Error(`invalid orphan PID file ${pidPath}; refusing to resume`, { cause: error });
    }
    if (record === null || typeof record !== "object" || !("pid" in record) || !("taskPath" in record) || record.taskPath !== taskPath || typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid < 1) {
      throw new Error(`orphan PID file ${pidPath} does not match this task; refusing to resume`);
    }
    await this.killOrphan(record.pid, taskPath);
    rmSync(pidPath, { force: true });
    return record.pid;
  }

  async run(taskPath: string, worktree: string, timeoutMs = 960_000): Promise<FixerResult> {
    let res: FixerResult | undefined;
    const pidPath = `${taskPath}.pid`;
    // Exit 75 means the provider was unreachable and the same command is safe to rerun.
    for (let attempt = 0; attempt < 3; attempt++) {
      let r: Awaited<ReturnType<Exec>>;
      try {
        r = await this.exec(this.bin, tirionArgs(taskPath, worktree, this.providerProfile), {
          cwd: worktree,
          timeoutMs,
          detached: true,
          onSpawn: (pid) => writeFileSync(pidPath, JSON.stringify({ pid, taskPath })),
        });
      } finally {
        rmSync(pidPath, { force: true });
      }
      res = parseTirionResult(r.code, r.stdout, r.stderr);
      if (res.status !== "connection_lost") break;
    }
    return res as FixerResult;
  }
}
