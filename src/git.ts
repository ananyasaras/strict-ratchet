import { existsSync, lstatSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Exec } from "./exec.js";

const IDENTITY = ["-c", "user.name=strict-ratchet", "-c", "user.email=noreply@example.invalid"];

/** Network git uses gh's credential helper: the token stays inside gh and is never printed or stored by us. */
const NET = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];

export class GitError extends Error {}

const isAbs = (p: string): boolean => resolve(p) === p || p.startsWith(sep);

function lstatExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Deterministic git. Each mutating call checks the world first. Never force-pushes. */
export class GitOps {
  constructor(private readonly exec: Exec) {}

  private async git(cwd: string, args: string[]): Promise<string> {
    const r = await this.exec("git", args, { cwd });
    if (r.code !== 0) throw new GitError(`git ${args[0] ?? ""} failed: ${r.stderr.trim()}`);
    return r.stdout;
  }

  /** Clones the fork once; later calls fetch. */
  async ensureClone(url: string, dir: string): Promise<void> {
    if (existsSync(join(dir, ".git"))) {
      await this.git(dir, [...NET, "fetch", "origin"]);
      return;
    }
    const r = await this.exec("git", [...NET, "clone", url, dir]);
    if (r.code !== 0) throw new GitError(`git clone failed: ${r.stderr.trim()}`);
  }

  /** Moves the clone's checked-out default branch to origin's tip when that is a fast-forward; never anything else. */
  async fastForward(dir: string, base: string): Promise<boolean> {
    return (await this.exec("git", ["merge", "--ff-only", "--quiet", `origin/${base}`], { cwd: dir })).code === 0;
  }

  async defaultBranchTip(dir: string, base: string): Promise<string> {
    return (await this.git(dir, ["rev-parse", `origin/${base}`])).trim();
  }

  /**
   * Creates the worktree on a fresh branch, or reuses the registered one. A leftover directory that git does not
   * know is removed first. Paths must be absolute; the worktree must lie outside the clone's own directory.
   */
  async ensureWorktree(repoDir: string, wtDir: string, branch: string, base: string): Promise<void> {
    if (!isAbs(repoDir) || !isAbs(wtDir)) throw new GitError("worktree paths must be absolute");
    const repo = resolve(repoDir);
    const wt = resolve(wtDir);
    if (wt === repo || repo.startsWith(wt + sep)) throw new GitError("refusing a worktree that contains the clone");
    await this.git(repo, ["worktree", "prune"]);
    const listed = await this.git(repo, ["worktree", "list", "--porcelain"]);
    if (!listed.split("\n").includes(`worktree ${wt}`)) {
      if (existsSync(wt)) rmSync(wt, { recursive: true, force: true });
      const exists = (await this.exec("git", ["rev-parse", "--verify", `refs/heads/${branch}`], { cwd: repo })).code === 0;
      const args = exists ? ["worktree", "add", wt, branch] : ["worktree", "add", "-b", branch, wt, `origin/${base}`];
      await this.git(repo, args);
    }
    const nm = join(wt, "node_modules");
    const target = join(repo, "node_modules");
    if (!lstatExists(nm) && existsSync(target)) symlinkSync(target, nm);
  }

  /** Where the branch left `ref`, so commits that landed on `ref` since are not counted as ours. */
  private async forkPoint(wt: string, ref: string): Promise<string> {
    return (await this.git(wt, ["merge-base", ref, "HEAD"])).trim();
  }

  /** Commits on the branch that `ref` does not have. */
  async commitsAhead(wt: string, ref: string): Promise<number> {
    return Number((await this.git(wt, ["rev-list", "--count", `${ref}..HEAD`])).trim());
  }

  /** Paths changed since the branch left `since`, plus uncommitted ones; ignored files are left out. */
  async changedFiles(wt: string, since = "HEAD"): Promise<string[]> {
    const status = await this.git(wt, ["status", "--porcelain", "--untracked-files=all"]);
    const dirty = status
      .split("\n")
      .filter((l) => l.length > 3)
      .map((l) => l.slice(3).trim());
    const committed = (await this.git(wt, ["diff", "--name-only", await this.forkPoint(wt, since)])).split("\n").filter((l) => l !== "");
    return [...new Set([...dirty, ...committed])].filter((p) => p !== "node_modules" && p !== ".ratchet-tsc.txt");
  }

  async diff(wt: string, since = "HEAD"): Promise<string> {
    return this.git(wt, ["diff", await this.forkPoint(wt, since)]);
  }

  async show(wt: string, ref: string, file: string): Promise<string> {
    return this.git(wt, ["show", `${ref}:${file}`]);
  }

  /** Commits only `files`. Returns false when there is nothing to commit. */
  async commitFile(wt: string, files: string | string[], message: string): Promise<boolean> {
    await this.git(wt, ["add", "--", ...(Array.isArray(files) ? files : [files])]);
    const staged = await this.exec("git", ["diff", "--cached", "--quiet"], { cwd: wt });
    if (staged.code === 0) return false;
    await this.git(wt, [...IDENTITY, "commit", "-q", "-m", message]);
    return true;
  }

  async headSha(wt: string): Promise<string> {
    return (await this.git(wt, ["rev-parse", "HEAD"])).trim();
  }

  async remoteSha(wt: string, branch: string): Promise<string | undefined> {
    const out = await this.git(wt, [...NET, "ls-remote", "--heads", "origin", branch]);
    return out.split(/\s+/)[0] || undefined;
  }

  /** Moves the worktree's branch to `ref`, e.g. the remote tip of our own PR branch. */
  async resetTo(wt: string, ref: string): Promise<void> {
    await this.git(wt, ["reset", "--hard", ref]);
  }

  /** Pushes only when the remote branch differs. Returns whether it pushed. Never forces. */
  async push(wt: string, branch: string): Promise<boolean> {
    const [local, remote] = [await this.headSha(wt), await this.remoteSha(wt, branch)];
    if (local === remote) return false;
    await this.git(wt, [...NET, "push", "origin", `HEAD:refs/heads/${branch}`]);
    return true;
  }
}
