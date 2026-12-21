import { join } from "node:path";
import { requireSonarKey, type RunOpts, type RunReport } from "./commands.js";
import type { SyncResult } from "./gh.js";
import type { RunLog } from "./log/runLog.js";
import { collectReport, writeReport } from "./report.js";
import type { ForkCfg } from "./repos.js";

export interface NightOpts {
  forks: ForkCfg[];
  hours: number;
  stateDir: string;
  /** Items worked per fork per cycle. */
  maxItems: number;
  heartbeatMs: number;
  /** An idle fork is re-harvested at most this often. */
  harvestEveryMs: number;
}

export interface NightDeps {
  runFork(opts: RunOpts, log: RunLog): Promise<RunReport>;
  syncFork(repo: string): Promise<SyncResult>;
  /** Records the fork's baseline (strict-only total on its default branch) in the ledger. */
  baseline?(opts: RunOpts, log: RunLog): Promise<number>;
  preflight?(providerProfiles: string[]): Promise<void>;
  /** Builds the HTML board after the report and returns its path. A failure is logged and never fails the night. */
  board?(stateDir: string, runsDir: string): Promise<string>;
  /** Starts a periodic callback independently of the work loop and returns its cancellation function. */
  startHeartbeat?(callback: () => void, intervalMs: number): () => void;
  now(): Date;
  sleep(ms: number): Promise<void>;
}

export type ForkState = "working" | "waiting_for_reset" | "idle" | "error";

export interface NightSummary {
  cycles: number;
  startedAt: string;
  endedAt: string;
  /** Last state of each fork that was run, and the forks skipped. */
  states: Record<string, ForkState>;
  skipped: string[];
}

const instant = (s: string): number => {
  const t = Date.parse(s);
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
};

/** Chronological by parsed instant (offsets respected); unparseable strings sort last; ties fall back to a stable string order. */
export const byInstant = (a: string, b: string): number => {
  const x = instant(a);
  const y = instant(b);
  if (x === y) return a.localeCompare(b, "en");
  return x < y ? -1 : 1;
};

function runOptsFor(f: ForkCfg, opts: NightOpts, deadlineAt: number): RunOpts {
  return { repo: f.repo, owner: f.repo.split("/")[0] ?? "", providerProfile: f.providerProfile, stateDir: opts.stateDir, sonarOrg: f.sonarOrg, sonarProjectKey: f.sonarProject, maxItems: opts.maxItems, wait: false, deadlineAt };
}

export const HEARTBEAT_INTERVAL_MS = 60_000;
export const DEFAULTS = { heartbeatMs: 10 * 60_000, harvestEveryMs: 60 * 60_000, maxItems: 3 };

/**
 * Drains the queue of every fork. Per fork: work while there are items; when only usage-limit waits remain, keep
 * polling every heartbeat; when empty, fast-forward the fork from upstream (skipped if diverged) and re-harvest
 * hourly. Every state is logged; the loop stops at the time limit.
 */
export async function runNight(opts: NightOpts, deps: NightDeps, log: RunLog): Promise<NightSummary> {
  const providerProfiles = [...new Set(opts.forks.map((f) => f.providerProfile))];
  if (providerProfiles.some((profile) => typeof profile !== "string" || profile.trim() === "" || /\s/.test(profile))) throw new Error("every fork must name a valid Tirion Provider profile");
  await deps.preflight?.(providerProfiles);
  const start = deps.now().getTime();
  const end = start + opts.hours * 3_600_000;
  const states: Record<string, ForkState> = {};
  const nextAt = new Map<string, number>();
  const skipped: string[] = [];
  const active: ForkCfg[] = [];
  for (const f of opts.forks) {
    try {
      requireSonarKey(f.sonarProject);
      if (f.sonarOrg === "") throw new Error("sonar_org is empty");
      active.push(f);
      nextAt.set(f.repo, start);
    } catch (e) {
      skipped.push(f.repo);
      log.append("night.skip_fork", { repo: f.repo, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  log.append("night.start", { hours: opts.hours, until: new Date(end).toISOString(), forks: active.map((f) => f.repo), providerProfiles: active.map((f) => ({ repo: f.repo, profile: f.providerProfile })), skipped });
  const heartbeat = () => log.append("night.heartbeat", { states: { ...states }, left_ms: Math.max(0, end - deps.now().getTime()) });
  const startHeartbeat = deps.startHeartbeat ?? ((callback: () => void, intervalMs: number) => {
    const timer = setInterval(callback, intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  });
  const stopHeartbeat = startHeartbeat(heartbeat, HEARTBEAT_INTERVAL_MS);
  let cycles = 0;
  let consecutiveProviderFailures = 0;
  try {
    for (const f of active) {
      if (!deps.baseline || deps.now().getTime() >= end) break;
      try {
        await deps.baseline(runOptsFor(f, opts, end), log);
      } catch (e) {
        log.append("night.error", { repo: f.repo, step: "baseline", error: e instanceof Error ? e.message : String(e) });
      }
    }
    nightLoop: while (deps.now().getTime() < end) {
    cycles += 1;
    for (const f of active) {
      const t = deps.now().getTime();
      if (t >= end) break;
      if ((nextAt.get(f.repo) ?? 0) > t) continue;
      const runOpts = runOptsFor(f, opts, end);
      try {
        const rep = await deps.runFork(runOpts, log);
        for (const item of rep.items) {
          if (item.outcome.stop?.code === "provider_error" || item.outcome.stop?.kind === "wait" && item.outcome.stop.reason.includes("provider unreachable")) consecutiveProviderFailures += 1;
          else consecutiveProviderFailures = 0;
        }
        const kinds = rep.items.map((i) => i.outcome.stop?.kind);
        if (rep.items.length === 0 && deps.now().getTime() >= end) {
          states[f.repo] = "idle";
        } else if (rep.items.length === 0) {
          states[f.repo] = "idle";
          const sync = await deps.syncFork(f.repo).catch((e: unknown) => {
            log.append("night.error", { repo: f.repo, step: "sync", error: String(e) });
            return "error" as const;
          });
          log.append("night.sync", { repo: f.repo, result: sync });
          // New upstream commits mean new work: look again at once, else hourly.
          nextAt.set(f.repo, deps.now().getTime() + (sync === "synced" ? 0 : opts.harvestEveryMs));
        } else if (kinds.every((k) => k === "wait")) {
          states[f.repo] = "waiting_for_reset";
          const until = rep.items.map((i) => i.outcome.waitUntil).filter((x): x is string => typeof x === "string").sort(byInstant)[0];
          log.append("night.waiting_for_reset", { repo: f.repo, until: until ?? null, items: rep.items.length });
          nextAt.set(f.repo, deps.now().getTime() + opts.heartbeatMs);
        } else {
          states[f.repo] = "working";
          nextAt.set(f.repo, deps.now().getTime());
        }
      } catch (e) {
        states[f.repo] = "error";
        log.append("night.error", { repo: f.repo, step: "run", error: e instanceof Error ? e.message : String(e) });
        nextAt.set(f.repo, deps.now().getTime() + opts.heartbeatMs);
      }
      log.append("night.state", { repo: f.repo, state: states[f.repo], cycle: cycles });
      if (consecutiveProviderFailures >= 3) {
        log.append("night.provider_circuit_breaker", { consecutive: consecutiveProviderFailures, message: "stopping after 3 consecutive environment/provider failures" });
        break nightLoop;
      }
    }
    const t = deps.now().getTime();
    if (t >= end) break;
    const soonest = Math.min(...active.map((f) => nextAt.get(f.repo) ?? end), end);
    if (soonest <= t) continue;
    const ms = Math.min(opts.heartbeatMs, soonest - t, end - t);
    await deps.sleep(ms);
    if (active.length === 0) break;
    }
  } finally {
    stopHeartbeat();
  }
  const endedAt = deps.now().toISOString();
  log.append("night.end", { cycles, states, skipped });
  return { cycles, startedAt: new Date(start).toISOString(), endedAt, states, skipped };
}

/** The night loop, then the morning report (Markdown + HTML) into `runsDir`. Returns the lines to print. */
export async function nightWithReport(opts: NightOpts, deps: NightDeps, log: RunLog, runsDir: string): Promise<string[]> {
  const sum = await runNight(opts, deps, log);
  const paths = writeReport(
    collectReport({ stateDir: opts.stateDir, logDirs: [join(opts.stateDir, "logs"), runsDir], since: new Date(sum.startedAt), now: deps.now() }),
    runsDir,
  );
  log.append("night.report", paths);
  const states = Object.entries(sum.states).map(([r, s]) => `${r}=${s}`).join(" ");
  const lines = [`night: ${sum.cycles} cycles${states ? `, ${states}` : ""}${sum.skipped.length > 0 ? `, skipped ${sum.skipped.join(", ")}` : ""}`, `report: ${paths.md}`, `report: ${paths.html}`];
  if (deps.board) {
    try {
      const board = await deps.board(opts.stateDir, runsDir);
      log.append("night.board", { path: board });
      lines.push(`board: ${board}`);
    } catch (e) {
      log.append("night.board_failed", { error: e instanceof Error ? e.message : String(e) });
    }
  }
  return lines;
}
