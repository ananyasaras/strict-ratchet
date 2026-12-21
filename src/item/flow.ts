import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflowCheckpoint,
} from "@future-agi/omega-core";
import { buildTask, CHECK_CMD, installCheck, writeTask, type TirionLauncher } from "../fixer.js";
import type { Exec } from "../exec.js";
import type { GhOps, RepoInfo } from "../gh.js";
import type { GitOps } from "../git.js";
import { analyzeStrict, fileId, type HarvestItem } from "../harvest/harvest.js";
import type { Ledger } from "../ledger/ledger.js";
import type { State } from "../ledger/states.js";
import type { RunLog } from "../log/runLog.js";
import { decideMerge } from "../merger.js";
import type { RunRecorder } from "../omega/runRecorder.js";
import type { SonarClient, SonarIssue } from "../sonar.js";
import { snapshot, verify, type Snapshot, type VerifyResult } from "../verify.js";

export type StopKind = "wait" | "retry" | "parked" | "human" | "merged";

/** Why an item ended parked or handed to a human. */
export type ReasonCode =
  | "banned_pattern"
  | "strict_lint_conflict"
  | "emit_changed"
  | "gate_failed"
  | "gate_timeout"
  | "timeout"
  | "ci_red"
  | "fixer_failed"
  | "provider_error"
  | "verify_failed";

export interface Stop {
  kind: StopKind;
  reason: string;
  code?: ReasonCode;
}

export function verifyCode(v: VerifyResult): ReasonCode {
  if (v.bannedHits.length > 0) return "banned_pattern";
  if (!v.lintOk) return "strict_lint_conflict";
  if (!v.emitIdentical) return "emit_changed";
  return "verify_failed";
}

export interface ItemCtx {
  fileId: string;
  repo: string;
  file: string;
  attempt: number;
  branch: string;
  worktree: string;
  before?: Snapshot;
  originalSource?: string;
  costUsd: number;
  /** Same cost in micro-dollars, and the part covered by the subscription (dollars and micros). */
  costMicros?: number;
  coveredUsd?: number;
  coveredMicros?: number;
  /** The file's strict errors before the first attempt; a retry's worktree no longer shows them. */
  diags?: ReturnType<typeof analyzeStrict>["diags"];
  /** Added plus removed lines in the verified diff. */
  linesChanged?: number;
  /** Emitted-JS diff from a failed verify; sent to the single retry. */
  emitDiff?: string;
  /** Lint/typecheck output from a failed verify; sent to the single retry. */
  lintOutput?: string;
  /** Offending added lines from a banned-pattern verdict; sent to the single retry. */
  bannedLines?: string[];
  /** Patch commit per fixer attempt: a recorded commit means Tirion is not run again for that attempt. */
  fixCommits?: Record<string, string>;
  /** Tirion session ids of every fixer run, for tracing a parked item. */
  sessions?: string[];
  fixerProvider?: string;
  fixerModel?: string;
  waitUntil?: string;
  gateWaitStartedAt?: string;
  sonarIssues?: SonarIssue[];
  verify?: VerifyResult;
  prNumber?: number;
  prUrl?: string;
  stop?: Stop;
}

export interface FlowDeps {
  ledger: Ledger;
  log: RunLog;
  git: GitOps;
  gh: GhOps;
  sonar: SonarClient;
  tirion: TirionLauncher;
  exec: Exec;
  recorder?: RunRecorder;
  fork: RepoInfo;
  /** Local clone of the fork; item worktrees hang off it. */
  repoDir: string;
  stateDir: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  gateTimeoutMs?: number;
  pollMs?: number;
  deadlineAt?: number;
  /** Seconds to wait for a reset when Tirion reports none. */
  defaultWaitMs?: number;
}

export interface ItemOutcome {
  state: State | undefined;
  stop: Stop | undefined;
  costUsd: number;
  prUrl: string | undefined;
  waitUntil: string | undefined;
}

const itemPath = (d: FlowDeps, id: string, ext: string) => join(d.stateDir, "items", `${id}.${ext}`);
export const GATE_MAX_WAIT_MS = 30 * 60_000;
/** How long a fixer already running at the deadline may still take to finish. */
export const FIXER_GRACE_MS = 60_000;
/** Verification commands still running this long after the deadline are killed, leaving time for the report. */
export const VERIFY_GRACE_MS = 90_000;
const GATE_POLL_WINDOW_MS = 5 * 60_000;

export function loadCtx(d: FlowDeps, item: HarvestItem): ItemCtx {
  const p = itemPath(d, item.fileId, "json");
  if (existsSync(p)) return JSON.parse(readFileSync(p, "utf8")) as ItemCtx;
  return {
    fileId: item.fileId,
    repo: item.repo,
    file: item.file,
    attempt: 0,
    branch: `ratchet/${item.fileId}`,
    worktree: join(d.stateDir, "worktrees", item.fileId),
    costUsd: 0,
  };
}

function saveJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

/** The repo's own lint command as its upstream workflows run it (never ours, never with --fix). */
export function detectLint(worktree: string, scripts: Record<string, string> | undefined): string[] | undefined {
  const dir = join(worktree, ".github", "workflows");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => /\.ya?ml$/.test(f) && f !== "ratchet-ci.yml").sort((a, b) => a.localeCompare(b, "en")) : [];
  for (const f of files) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      const m = /^\s*(?:-\s*)?run:\s*(npx eslint\b.*|npm run lint\b.*)$/.exec(line);
      if (m?.[1]) return withoutFix(m[1].split(/\s+/));
    }
  }
  const lint = scripts?.["lint"];
  if (lint && /\beslint\b/.test(lint)) {
    const words = withoutFix(lint.split(/\s+/));
    return words[0] === "eslint" ? ["npx", ...words] : words;
  }
  return undefined;
}

const withoutFix = (cmd: string[]): string[] => cmd.filter((w) => w !== "--fix");

export function detectCmds(worktree: string): { build: string[] | undefined; test: string[] | undefined; lint?: string[] | undefined; typecheck?: string[] | undefined } {
  try {
    const pkg = JSON.parse(readFileSync(join(worktree, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    return {
      build: pkg.scripts?.["build"] ? ["npm", "run", "build"] : undefined,
      test: pkg.scripts?.["test"] ? ["npm", "test"] : undefined,
      lint: detectLint(worktree, pkg.scripts),
      typecheck: pkg.scripts?.["typecheck"] ? ["npm", "run", "typecheck"] : undefined,
    };
  } catch {
    return { build: undefined, test: undefined };
  }
}

/**
 * Start-of-run reconciliation with GitHub. An item whose PR is already merged becomes `merged` (no new PR, no
 * rework). An open PR is re-polled and merged when every check and the gate are green, the emit is identical and
 * it touched only its file.
 */
export async function reconcileFork(d: FlowDeps): Promise<{ merged: string[]; checked: number; alreadyRecorded: number }> {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const budgetRemaining = () => d.deadlineAt === undefined || (d.now ?? (() => new Date()))().getTime() < d.deadlineAt;
  const out = { merged: [] as string[], checked: 0, alreadyRecorded: d.ledger.list("merged").filter((l) => l.repo === d.fork.nameWithOwner).length };
  for (const e of d.ledger.list()) {
    if (!budgetRemaining()) break;
    if (e.repo !== d.fork.nameWithOwner || !["pushed", "pr_open", "gate_pending", "pr_for_human", "parked"].includes(e.state)) continue;
    const id = fileId(e.repo, e.file);
    const p = itemPath(d, id, "json");
    if (!existsSync(p)) continue;
    const ctx = JSON.parse(readFileSync(p, "utf8")) as ItemCtx;
    if (ctx.prNumber === undefined) {
      // A kill between "PR created" and the save leaves no number: find the PR by our own branch.
      const found = await d.gh.findPr(d.fork.nameWithOwner, ctx.branch);
      if (!found) continue;
      ctx.prNumber = found.number;
      ctx.prUrl = found.url;
    }
    out.checked += 1;
    const pr = ctx.prNumber;
    const state = await d.gh.prState(d.fork.nameWithOwner, pr);
    const finish = (how: string) => {
      if (e.state === "pushed") d.ledger.transition(e.id, "pr_open");
      d.ledger.transition(e.id, "merged");
      ctx.stop = { kind: "merged", reason: how };
      saveJson(p, ctx);
      d.log.append("reconcile.merged", { fileId: id, pr, how });
      out.merged.push(id);
    };
    if (state === "MERGED") {
      finish("already merged on GitHub");
      continue;
    }
    if (state !== "OPEN" || e.state === "parked" || e.state === "pushed") continue;
    if (!budgetRemaining()) break;
    const ci = await d.gh.ciState(d.fork.nameWithOwner, pr);
    const gate = ci === "green" && budgetRemaining()
      ? await d.sonar.waitForGate(pr, { timeoutMs: 0, intervalMs: 1, sleep, shouldPoll: budgetRemaining })
      : "NONE";
    if (!budgetRemaining()) break;
    const v = ctx.verify;
    const ok = ci === "green" && gate === "OK" && v !== undefined && v.emitIdentical && v.onlyTargetFile && v.lintOk !== false;
    d.log.append("reconcile.poll", { fileId: id, pr, ci, gate, merge: ok });
    if (ok) {
      await d.gh.merge(d.fork.nameWithOwner, pr);
      finish("merged on re-poll: all checks green");
    }
  }
  return out;
}

function clearCheckpoint(d: FlowDeps, id: string): void {
  rmSync(itemPath(d, id, "cp.json"), { force: true });
  rmSync(itemPath(d, id, "journal.jsonl"), { force: true });
}

/** Runs one item through prepare -> fix -> verify -> publish -> gate -> merge as an Omega checkpointed workflow. */
export async function processItem(item: HarvestItem, d: FlowDeps): Promise<ItemOutcome> {
  const now = d.now ?? (() => new Date());
  const ctx = loadCtx(d, item);
  const save = () => saveJson(itemPath(d, item.fileId, "json"), ctx);
  const taskPath = join(d.stateDir, "tasks", `${ctx.fileId}.${ctx.attempt}.md`);
  const orphanPid = await d.tirion.stopOrphan(taskPath);
  if (orphanPid !== undefined) {
    const baseRef = `origin/${d.fork.defaultBranch}`;
    if (existsSync(ctx.worktree)) await d.git.resetTo(ctx.worktree, baseRef);
    ctx.before = undefined;
    ctx.originalSource = undefined;
    ctx.diags = undefined;
    ctx.fixCommits = undefined;
    ctx.verify = undefined;
    ctx.sonarIssues = undefined;
    ctx.emitDiff = undefined;
    ctx.lintOutput = undefined;
    ctx.bannedLines = undefined;
    ctx.prNumber = undefined;
    ctx.prUrl = undefined;
    ctx.gateWaitStartedAt = undefined;
    ctx.waitUntil = undefined;
    ctx.stop = undefined;
    clearCheckpoint(d, ctx.fileId);
    save();
    d.log.append("fixer.orphan_recovered", { fileId: ctx.fileId, pid: orphanPid, resetTo: baseRef, attempt: ctx.attempt });
  }

  if (ctx.waitUntil && now().getTime() < Date.parse(ctx.waitUntil)) {
    return outcome(d, ctx, { kind: "wait", reason: `waiting for reset until ${ctx.waitUntil}` });
  }
  ctx.waitUntil = undefined;
  ctx.stop = undefined;

  for (;;) {
    const runId = await d.recorder?.begin(ctx.fileId, ctx.attempt);
    try {
      await runWorkflow(item, ctx, d, save);
      // A finished workflow (even one that stopped on purpose) is never resumed; only a thrown failure is.
      clearCheckpoint(d, ctx.fileId);
    } catch (e) {
      await d.recorder?.finish(runId ?? "", "failed", String(e));
      d.log.append("flow.error", { fileId: ctx.fileId, error: String(e) });
      throw e;
    }
    const stop = ctx.stop as Stop | undefined;
    await d.recorder?.finish(runId ?? "", stop?.kind === "wait" ? "waiting" : "done", stop?.reason ?? "completed");
    if (stop?.kind === "retry" && ctx.attempt === 0) {
      ctx.attempt = 1;
      ctx.stop = undefined;
      clearCheckpoint(d, ctx.fileId);
      save();
      continue;
    }
    break;
  }
  save();
  return outcome(d, ctx, ctx.stop);
}

function outcome(d: FlowDeps, ctx: ItemCtx, stop: Stop | undefined): ItemOutcome {
  const entry = d.ledger.list().find((l) => l.repo === ctx.repo && l.file === ctx.file);
  return { state: entry?.state, stop, costUsd: ctx.costUsd, prUrl: ctx.prUrl, waitUntil: ctx.waitUntil };
}

async function runWorkflow(item: HarvestItem, ctx: ItemCtx, d: FlowDeps, save: () => void): Promise<void> {
  const now = d.now ?? (() => new Date());
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const base = d.fork.defaultBranch;
  const baseRef = `origin/${base}`;

  const entryOf = () => {
    const e = d.ledger.list().find((l) => l.repo === ctx.repo && l.file === ctx.file);
    if (!e) throw new Error(`No ledger entry for ${ctx.repo}/${ctx.file}`);
    return e;
  };
  /** Commits the ledger transition (and logs it) before the caller performs its side effect. */
  const move = (to: State) => {
    const e = entryOf();
    if (e.state === to) return;
    d.ledger.transition(e.id, to);
    d.log.append("ledger.transition", { fileId: ctx.fileId, from: e.state, to });
  };
  const halt = (kind: StopKind, reason: string, to: State, code?: ReasonCode) => {
    move(to);
    ctx.stop = code ? { kind, reason, code } : { kind, reason };
    d.log.append("item.stop", { fileId: ctx.fileId, kind, reason, code: code ?? null });
    save();
  };
  const pastDeadline = () => d.deadlineAt !== undefined && now().getTime() >= d.deadlineAt;
  /** Stops without changing state, so the next run picks the item up where it is. */
  const deferBefore = (what: string) => halt("wait", `night budget exhausted before ${what}; resumes next run`, entryOf().state);
  const RANK: State[] = ["queued", "fixing", "patched", "pushed", "pr_open", "gate_pending", "merged"];
  /** Forward-only move of the happy path: a re-run after a kill finds the state already reached and skips it. */
  const advance = (to: State) => {
    const e = entryOf();
    const have = RANK.indexOf(e.state);
    if (have !== -1 && have >= RANK.indexOf(to)) return;
    move(to);
  };
  const step = (name: string, run: () => Promise<void>) =>
    tool({
      name,
      description: `Item step ${name}`,
      inputSchema: { type: "object", additionalProperties: true },
      // Every step checks the world first, so the journal may run it again after a kill.
      annotations: { idempotent: true },
      execute: async () => {
        if (!ctx.stop) {
          if (entryOf().state === "gate_pending" && name !== "gate") return { ok: true };
          d.log.append("step.start", { fileId: ctx.fileId, step: name, attempt: ctx.attempt });
          await run();
          save();
        }
        return { ok: true };
      },
    });

  const prepare = step("prepare", async () => {
    const e = entryOf();
    if (e.state === "queued" || e.state === "waiting_for_reset") move("fixing");
    await d.git.ensureWorktree(d.repoDir, ctx.worktree, ctx.branch, base);
    if (!ctx.before) {
      ctx.before = snapshot(ctx.worktree);
      ctx.originalSource = await d.git.show(ctx.worktree, baseRef, ctx.file);
    }
  });

  const fix = step("fix", async () => {
    if (ctx.fixCommits?.[ctx.attempt]) {
      d.log.append("fix.skip", { fileId: ctx.fileId, attempt: ctx.attempt, reason: "patch commit recorded", sha: ctx.fixCommits[ctx.attempt] });
      return;
    }
    if (ctx.attempt === 0) {
      const head = await d.git.headSha(ctx.worktree);
      if ((await d.git.commitsAhead(ctx.worktree, baseRef)) > 0) {
        ctx.fixCommits = { ...ctx.fixCommits, 0: head };
        d.log.append("fix.skip", { fileId: ctx.fileId, attempt: 0, reason: "patch commit already on the branch", sha: head });
        return;
      }
    }
    if (pastDeadline()) {
      deferBefore("the fixer");
      return;
    }
    const retry = ctx.attempt > 0 && ctx.diags !== undefined;
    const diags = (retry ? ctx.diags : undefined) ?? analyzeStrict(ctx.worktree).diags.filter((x) => x.file === ctx.file);
    ctx.diags = diags;
    await installCheck(d.exec, ctx.worktree, ctx.file);
    const taskPath = join(d.stateDir, "tasks", `${ctx.fileId}.${ctx.attempt}.md`);
    writeTask(
      taskPath,
      buildTask({ file: ctx.file, diags, retry, reproduceCommand: CHECK_CMD, sonarIssues: ctx.sonarIssues, emitDiff: ctx.emitDiff, lintOutput: ctx.lintOutput, bannedLines: ctx.bannedLines }),
    );
    d.log.append("fixer.start", { fileId: ctx.fileId, attempt: ctx.attempt, errors: diags.length, providerProfile: d.tirion.providerProfile });
    const left = d.deadlineAt === undefined ? undefined : Math.max(0, d.deadlineAt - now().getTime()) + FIXER_GRACE_MS;
    const r = await d.tirion.run(taskPath, ctx.worktree, left === undefined ? undefined : Math.min(left, 960_000));
    ctx.costUsd += r.costUsd ?? 0;
    ctx.costMicros = (ctx.costMicros ?? 0) + (r.costMicros ?? 0);
    ctx.coveredUsd = (ctx.coveredUsd ?? 0) + (r.coveredUsd ?? 0);
    ctx.coveredMicros = (ctx.coveredMicros ?? 0) + (r.coveredMicros ?? 0);
    if (r.sessionId) ctx.sessions = [...(ctx.sessions ?? []), r.sessionId];
    ctx.fixerProvider = d.tirion.providerProfile;
    ctx.fixerModel = r.models?.[0];
    d.log.append("fixer.end", { fileId: ctx.fileId, status: r.status, providerProfile: d.tirion.providerProfile, costUsd: r.costUsd ?? null, costMicros: r.costMicros ?? null, coveredUsd: r.coveredUsd ?? null, coveredMicros: r.coveredMicros ?? null, sessionId: r.sessionId ?? null, models: r.models ?? null, reasoningEffort: r.reasoningEffort ?? null, totalCostUsd: ctx.costUsd, detail: r.detail });
    if (r.status !== "ok" && pastDeadline()) {
      // A fixer cut off by the deadline is not a verdict on the file: drop its partial edits and rerun next time.
      await d.git.resetTo(ctx.worktree, "HEAD");
      deferBefore("the fixer finished");
    } else if (r.status === "usage_limit") {
      const until = r.resetAt ?? new Date(now().getTime() + (d.defaultWaitMs ?? 5 * 3600_000)).toISOString();
      ctx.waitUntil = until;
      d.log.append("provider_wait", { fileId: ctx.fileId, resetAt: until, reported: r.resetAt !== undefined });
      halt("wait", `usage limit; retry after ${until}`, "waiting_for_reset", "provider_error");
    } else if (r.status === "connection_lost") {
      const until = new Date(now().getTime() + 15 * 60_000).toISOString();
      ctx.waitUntil = until;
      d.log.append("provider_wait", { fileId: ctx.fileId, resetAt: until, reported: false, reason: "connection lost (exit 75)" });
      halt("wait", `provider unreachable; retry after ${until}`, "waiting_for_reset", "provider_error");
    } else if (r.status === "environment_error") {
      const until = new Date(now().getTime() + 15 * 60_000).toISOString();
      ctx.waitUntil = until;
      d.log.append("provider_wait", { fileId: ctx.fileId, resetAt: until, reported: false, reason: "environment/provider failure", detail: r.detail });
      halt("wait", `environment/provider failure; retry after ${until}: ${r.detail}`, "waiting_for_reset", "provider_error");
    } else if (r.status === "failed") {
      halt("parked", `fixer failed: ${r.detail}`, "parked", /exit 143|timed? ?out/i.test(r.detail) ? "timeout" : "fixer_failed");
    } else {
      // Commit the patch at once: from here a restart adopts it instead of paying for Tirion again.
      await d.git.commitFile(ctx.worktree, ctx.file, `Strict: patch ${ctx.file} (attempt ${ctx.attempt})`);
      ctx.fixCommits = { ...ctx.fixCommits, [ctx.attempt]: await d.git.headSha(ctx.worktree) };
      save();
      d.log.append("fix.committed", { fileId: ctx.fileId, attempt: ctx.attempt, sha: ctx.fixCommits[ctx.attempt] });
    }
  });

  const verifyStep = step("verify", async () => {
    if (pastDeadline()) {
      deferBefore("verification");
      return;
    }
    const cmds = detectCmds(ctx.worktree);
    const diff = await d.git.diff(ctx.worktree, baseRef);
    const v = await verify({
      worktree: ctx.worktree,
      file: ctx.file,
      before: ctx.before as Snapshot,
      originalSource: ctx.originalSource ?? "",
      diff,
      changedFiles: await d.git.changedFiles(ctx.worktree, baseRef),
      buildCmd: cmds.build,
      testCmd: cmds.test,
      lintCmd: cmds.lint,
      typecheckCmd: cmds.typecheck,
      // Each command gets only the time left; its whole process group is killed, so a hung test cannot overrun.
      exec: d.deadlineAt === undefined ? d.exec : (cmd, args, opts) => d.exec(cmd, args, { ...opts, detached: true, timeoutMs: Math.min(opts?.timeoutMs ?? Number.POSITIVE_INFINITY, Math.max(0, (d.deadlineAt as number) - now().getTime()) + VERIFY_GRACE_MS) }),
    });
    // A check that failed after the deadline may only have been cut off: verify again next run.
    if (pastDeadline() && !(v.buildOk && v.testsOk && v.lintOk)) {
      deferBefore("verification finished");
      return;
    }
    ctx.verify = v;
    ctx.linesChanged = diff.split("\n").filter((l) => /^[+-](?![+-]{2} )/.test(l)).length;
    d.log.append("verify.result", { fileId: ctx.fileId, ok: v.ok, reasons: v.reasons, totalBefore: v.totalBefore, totalAfter: v.totalAfter, lintOk: v.lintOk, assertions: v.assertions });
    // Emit changes and the repo's own lint are fixable verdicts, once: the retry shows Tirion the evidence.
    const fixable = v.reasons.length > 0 && v.reasons.every((r) => r === "transpiled JS differs" || r === "lint failed" || r.startsWith("banned pattern"));
    if (!v.ok && fixable && ctx.attempt === 0) {
      ctx.emitDiff = v.emitDiff || undefined;
      ctx.lintOutput = v.lintOutput || undefined;
      ctx.bannedLines = v.bannedHits.length > 0 ? v.bannedHits.map((h) => `${h.pattern}: ${h.line}`) : undefined;
      halt("retry", `${v.reasons.join("; ")}; retrying once with the evidence`, "fixing");
    } else if (!v.ok) halt("parked", `verify failed: ${v.reasons.join("; ")}${v.lintOutput ? `\n${v.lintOutput}` : ""}${v.emitDiff ? `\n${v.emitDiff}` : ""}`, "parked", verifyCode(v));
    else advance("patched");
  });

  const publish = step("publish", async () => {
    const msg = `Strict: make ${ctx.file} strict-clean (type-only)`;
    await d.git.commitFile(ctx.worktree, ctx.file, msg);
    advance("pushed");
    const pushed = await d.git.push(ctx.worktree, ctx.branch);
    d.log.append("git.push", { fileId: ctx.fileId, branch: ctx.branch, pushed });
    advance("pr_open");
    const { pr, created } = await d.gh.ensurePr(
      d.fork.nameWithOwner,
      ctx.branch,
      base,
      msg,
      `Automated strict-mode fix for \`${ctx.file}\`. Type-level edits only; emitted JS is unchanged.`,
    );
    ctx.prNumber = pr.number;
    ctx.prUrl = pr.url;
    d.log.append("pr.ready", { fileId: ctx.fileId, pr: pr.number, url: pr.url, created });
    advance("gate_pending");
  });

  const gate = step("gate", async () => {
    const pr = ctx.prNumber as number;
    const budgetRemaining = () => d.deadlineAt === undefined || now().getTime() < d.deadlineAt;
    const deferUntilNextRun = () => {
      ctx.waitUntil = new Date(now().getTime() + (d.pollMs ?? 20_000)).toISOString();
      halt("wait", `night budget exhausted; gate remains pending until ${ctx.waitUntil}`, "gate_pending");
    };
    if ((await d.gh.prState(d.fork.nameWithOwner, pr)) === "MERGED") {
      advance("merged");
      ctx.stop = { kind: "merged", reason: "already merged on GitHub" };
      d.log.append("pr.merged", { fileId: ctx.fileId, pr, merged: false, already: true });
      return;
    }
    const storedGateStart = ctx.gateWaitStartedAt ? Date.parse(ctx.gateWaitStartedAt) : Number.NaN;
    const gateStart = Number.isFinite(storedGateStart) ? storedGateStart : now().getTime();
    ctx.gateWaitStartedAt = new Date(gateStart).toISOString();
    const remaining = Math.max(0, GATE_MAX_WAIT_MS - Math.max(0, now().getTime() - gateStart));
    const status = await d.sonar.waitForGate(pr, {
      timeoutMs: Math.min(d.gateTimeoutMs ?? GATE_POLL_WINDOW_MS, remaining, d.deadlineAt === undefined ? Number.POSITIVE_INFINITY : Math.max(0, d.deadlineAt - now().getTime())),
      intervalMs: d.pollMs ?? 20_000,
      sleep,
      shouldPoll: budgetRemaining,
    });
    d.log.append("sonar.gate", { fileId: ctx.fileId, pr, status, attempt: ctx.attempt, gateElapsedMs: Math.max(0, now().getTime() - gateStart) });
    if (!budgetRemaining()) {
      deferUntilNextRun();
      return;
    }
    if (status === "ERROR") {
      ctx.gateWaitStartedAt = undefined;
      ctx.waitUntil = undefined;
      if (ctx.attempt === 0) {
        ctx.sonarIssues = await d.sonar.newIssues(pr);
        halt("retry", "gate failed; retrying once with new issues", "fixing");
      } else {
        halt("parked", "gate failed twice", "parked", "gate_failed");
      }
      return;
    }
    if (status === "NONE") {
      const elapsed = Math.max(0, now().getTime() - gateStart);
      if (elapsed >= GATE_MAX_WAIT_MS) {
        ctx.gateWaitStartedAt = undefined;
        ctx.waitUntil = undefined;
        halt("human", "Sonar gate did not return a verdict within 30 minutes", "pr_for_human", "gate_timeout");
      } else {
        const nextPoll = new Date(now().getTime() + Math.min(d.pollMs ?? 20_000, GATE_MAX_WAIT_MS - elapsed)).toISOString();
        ctx.waitUntil = nextPoll;
        halt("wait", `Sonar gate pending; retry after ${nextPoll}`, "gate_pending", "gate_timeout");
      }
      return;
    }
    ctx.gateWaitStartedAt = undefined;
    ctx.waitUntil = undefined;
    if (status === "WARN") {
      halt("human", "Sonar gate returned WARN", "pr_for_human", "gate_failed");
      return;
    }
    let ci = await d.gh.ciState(d.fork.nameWithOwner, pr);
    if (!budgetRemaining()) {
      deferUntilNextRun();
      return;
    }
    for (let waited = 0; ci === "pending" && waited < (d.gateTimeoutMs ?? 900_000); waited += d.pollMs ?? 20_000) {
      const interval = d.pollMs ?? 20_000;
      const remainingBudget = d.deadlineAt === undefined ? interval : Math.max(0, d.deadlineAt - now().getTime());
      if (remainingBudget === 0) {
        deferUntilNextRun();
        return;
      }
      await sleep(Math.min(interval, remainingBudget));
      if (!budgetRemaining()) {
        deferUntilNextRun();
        return;
      }
      ci = await d.gh.ciState(d.fork.nameWithOwner, pr);
      if (!budgetRemaining()) {
        deferUntilNextRun();
        return;
      }
    }
    const v = ctx.verify as VerifyResult;
    const decision = decideMerge({ gate: status, ci, emitIdentical: v.emitIdentical, onlyTargetFile: v.onlyTargetFile, risky: false });
    d.log.append("merge.decision", { fileId: ctx.fileId, merge: decision.merge, reasons: decision.reasons });
    if (!decision.merge) {
      halt("human", decision.reasons.join("; "), "pr_for_human", ci !== "green" ? "ci_red" : decision.reasons.some((x) => x.startsWith("SonarQube")) ? "gate_failed" : !v.emitIdentical ? "emit_changed" : "verify_failed");
      return;
    }
    advance("merged");
    const merged = await d.gh.merge(d.fork.nameWithOwner, pr);
    d.log.append("pr.merged", { fileId: ctx.fileId, pr, merged });
    ctx.stop = { kind: "merged", reason: "merged on green gate" };
  });

  const steps = [prepare, fix, verifyStep, publish, gate];
  const wf = defineWorkflow({
    name: `item-${ctx.fileId}`,
    steps: [inputStep("in"), ...steps.map((t) => toolStep(t.name, t)), outputStep("out")],
  });
  const app = createOmega({ tools: steps });
  const cpPath = itemPath(d, ctx.fileId, "cp.json");
  const runner = new AgentWorkflowRunner({
    runtime: app.runtime,
    onCheckpoint: (cp) => saveJson(cpPath, cp),
    // Durable tool journal: a killed run replays finished steps and re-runs only the interrupted one.
    journal: { store: new FileOmegaDurableTaskJournalStore(itemPath(d, ctx.fileId, "journal.jsonl")), runId: `item-${ctx.fileId}` },
  });
  const input = { input: { fileId: ctx.fileId, attempt: ctx.attempt } };
  if (existsSync(cpPath)) {
    const cp = JSON.parse(readFileSync(cpPath, "utf8")) as AgentWorkflowCheckpoint;
    d.log.append("workflow.resume", { fileId: ctx.fileId, checkpoint: cp.id });
    const out = await runner.resume(wf.workflow, input, { checkpoint: cp });
    if (out.status === "failed") throw new Error(`workflow failed: ${JSON.stringify(out.output)}`);
    return;
  }
  const out = await runner.run(wf.workflow, input);
  if (out.status === "failed") throw new Error(`workflow failed: ${JSON.stringify(out.output)}`);
}
