import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realExec, type Exec, type ExecResult } from "../src/exec.js";
import type { RepoInfo } from "../src/gh.js";

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "pipe" }).toString();

export const SRC = "export function f(a) { return a; }\n";
export const FIXED = "export function f(a: number) { return a; }\n";

/** A local bare repo standing in for the fork. `url + ".git"` is the bare directory. */
export function makeOrigin(pkg: Record<string, unknown> = { name: "x" }, extra: Record<string, string> = {}): { root: string; bare: string; url: string } {
  const root = mkdtempSync(join(tmpdir(), "env-"));
  const work = join(root, "work");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  writeFileSync(join(work, "package.json"), JSON.stringify(pkg));
  writeFileSync(join(work, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "es2020", module: "commonjs", lib: ["es2020"], noEmit: true }, include: ["*.ts"] }));
  writeFileSync(join(work, "a.ts"), SRC);
  for (const [p, c] of Object.entries(extra)) {
    mkdirSync(join(work, p, ".."), { recursive: true });
    writeFileSync(join(work, p), c);
  }
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "init");
  const bare = join(root, "origin.git");
  git(root, "clone", "-q", "--bare", work, bare);
  return { root, bare, url: join(root, "origin") };
}

export const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });

export const fixAndReport = (cwd: string): ExecResult => {
  const p = join(cwd, "a.ts");
  writeFileSync(p, readFileSync(p, "utf8").replace("(a)", "(a: number)"));
  return ok(JSON.stringify({ outcome: { status: "ok" }, usage: { cost_usd: 0.5 } }));
};

export interface FakeOpts {
  tirion?: (cwd: string, call: number) => ExecResult;
  ci?: string;
  /** Conclusion of an extra upstream check ("Build"). */
  upstream?: string;
  workflowPresent?: boolean;
  /** The PR is already merged on GitHub. */
  prMerged?: boolean;
  /** The PR already exists for our branch. */
  prExists?: boolean;
}

/** Routes gh, npm and tirion to stubs; git runs for real against the local bare repo. */
export function fakeExec(url: string, o: FakeOpts = {}) {
  const state = { created: o.prExists ?? false, merged: o.prMerged ?? false, tirionCalls: 0 };
  const pr = { number: 7, url: "https://example.invalid/pull/7", state: "OPEN" };
  const exec: Exec = async (cmd, args, opts) => {
    if (cmd === "npm") return ok();
    if (cmd === "bash") return ok("3\n");
    if (cmd === "tirion") {
      state.tirionCalls += 1;
      return (o.tirion ?? fixAndReport)(opts?.cwd ?? "", state.tirionCalls);
    }
    if (cmd === "gh") {
      const [a, b] = args;
      if (a === "repo") {
        return ok(JSON.stringify({ nameWithOwner: "me/fork", url, isFork: true, parent: { owner: { login: "up" }, name: "fork" }, defaultBranchRef: { name: "main" } }));
      }
      if (a === "api") return o.workflowPresent ? ok() : { code: 1, stdout: "", stderr: "404" };
      if (a === "pr" && b === "list") return ok(JSON.stringify(state.created ? [pr] : []));
      if (a === "pr" && b === "create") {
        state.created = true;
        return ok();
      }
      if (a === "pr" && b === "merge") {
        state.merged = true;
        return ok();
      }
      if (a === "pr" && b === "view") {
        return ok(
          args.includes("statusCheckRollup")
            ? JSON.stringify({ statusCheckRollup: [{ name: "ratchet-ci", status: "COMPLETED", conclusion: o.ci ?? "SUCCESS" }, ...(o.upstream ? [{ name: "Build", status: "COMPLETED", conclusion: o.upstream }] : [])] })
            : JSON.stringify({ state: state.merged ? "MERGED" : "OPEN" }),
        );
      }
      return { code: 1, stdout: "", stderr: "unhandled gh call" };
    }
    return realExec(cmd, args, opts);
  };
  return { exec, state };
}

export const forkInfo = (url: string): RepoInfo => ({ nameWithOwner: "me/fork", url, isFork: true, parent: "up/fork", defaultBranch: "main" });
