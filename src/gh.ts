import type { Exec } from "./exec.js";

export class GhError extends Error {}

export interface RepoInfo {
  nameWithOwner: string;
  url: string;
  isFork: boolean;
  parent: string | undefined;
  defaultBranch: string;
}

export interface PrInfo {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
}

/** Name of the workflow and job that templates/fork/ratchet-ci.yml defines. */
export const RATCHET_CHECK = "ratchet-ci";

export type CiState = "green" | "pending" | "red";

/** Deterministic gh. Always scoped with --repo to the fork; upstream is never named. */
export class GhOps {
  constructor(private readonly exec: Exec) {}

  private async gh(args: string[]): Promise<string> {
    const r = await this.exec("gh", args);
    if (r.code !== 0) throw new GhError(`gh ${args.slice(0, 2).join(" ")} failed: ${r.stderr.trim()}`);
    return r.stdout;
  }

  async repoInfo(repo: string): Promise<RepoInfo> {
    const raw = JSON.parse(await this.gh(["repo", "view", repo, "--json", "nameWithOwner,url,isFork,parent,defaultBranchRef"])) as {
      nameWithOwner: string;
      url: string;
      isFork: boolean;
      parent?: { owner?: { login?: string }; name?: string } | null;
      defaultBranchRef?: { name?: string } | null;
    };
    const p = raw.parent;
    return {
      nameWithOwner: raw.nameWithOwner,
      url: raw.url,
      isFork: raw.isFork,
      parent: p?.owner?.login && p.name ? `${p.owner.login}/${p.name}` : undefined,
      defaultBranch: raw.defaultBranchRef?.name ?? "",
    };
  }

  async fileExists(repo: string, path: string, ref: string): Promise<boolean> {
    const r = await this.exec("gh", ["api", `repos/${repo}/contents/${path}?ref=${ref}`, "--silent"]);
    return r.code === 0;
  }

  async findPr(repo: string, branch: string): Promise<PrInfo | undefined> {
    const list = JSON.parse(await this.gh(["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--json", "number,url,state"])) as PrInfo[];
    return list[0];
  }

  /** Opens a PR inside the fork (base is the fork's own branch), or returns the existing one. */
  async ensurePr(repo: string, branch: string, base: string, title: string, body: string): Promise<{ pr: PrInfo; created: boolean }> {
    const existing = await this.findPr(repo, branch);
    if (existing) return { pr: existing, created: false };
    await this.gh(["pr", "create", "--repo", repo, "--head", branch, "--base", base, "--title", title, "--body", body]);
    const pr = await this.findPr(repo, branch);
    if (!pr) throw new GhError("PR was not found after creation");
    return { pr, created: true };
  }

  /** CI state of a PR from the `ratchet-ci` check only. SonarQube (read from its own gate) and upstream's workflows are ignored. */
  async ciState(repo: string, number: number): Promise<CiState> {
    const raw = JSON.parse(await this.gh(["pr", "view", String(number), "--repo", repo, "--json", "statusCheckRollup"])) as {
      statusCheckRollup?: { name?: string; workflowName?: string; status?: string; conclusion?: string; state?: string; context?: string }[];
    };
    const checks = (raw.statusCheckRollup ?? []).filter((c) => c.name === RATCHET_CHECK || c.workflowName === RATCHET_CHECK);
    if (checks.length === 0) return "pending";
    let pending = false;
    for (const c of checks) {
      const done = c.status === undefined ? c.state !== "PENDING" : c.status === "COMPLETED";
      const verdict = c.conclusion ?? c.state;
      if (!done) pending = true;
      else if (verdict !== "SUCCESS" && verdict !== "NEUTRAL" && verdict !== "SKIPPED") return "red";
    }
    return pending ? "pending" : "green";
  }

  async prState(repo: string, number: number): Promise<PrInfo["state"]> {
    const raw = JSON.parse(await this.gh(["pr", "view", String(number), "--repo", repo, "--json", "state"])) as { state: PrInfo["state"] };
    return raw.state;
  }

  /** Squash-merges an open PR; does nothing when it is already merged. */
  async merge(repo: string, number: number): Promise<boolean> {
    if ((await this.prState(repo, number)) !== "OPEN") return false;
    await this.gh(["pr", "merge", String(number), "--repo", repo, "--squash"]);
    return true;
  }
}
