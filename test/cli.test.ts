import { describe, expect, it } from "vitest";
import { COMMANDS, commonOpts, main, type CliDeps } from "../src/cli.js";
import { resolveStateDir } from "../src/config.js";
import type { RunOpts } from "../src/commands.js";

const report = (kind?: "merged" | "parked") => ({
  fork: "me/fork",
  reasons: (kind === "parked" ? { emit_changed: 1 } : {}) as Record<string, number>,
  items: kind ? [{ fileId: "x", file: "a.ts", outcome: { state: undefined, stop: { kind, reason: "r" }, costUsd: 0, prUrl: undefined, waitUntil: undefined } }] : [],
});

function deps(kind?: "merged" | "parked", seen: RunOpts[] = []): CliDeps {
  return {
    env: { GITHUB_OWNER: "me", SONAR_ORG: "org", SONAR_FORK_PROJECT_KEY: "key", TIRION_BUILD_PROVIDER_PROFILE: "chatgpt" },
    initFork: async (o) => {
      seen.push({ ...o, maxItems: 0, wait: false });
      return { prUrl: "https://x/pull/1", skipped: false };
    },
    run: async (o) => {
      seen.push(o);
      return report(kind);
    },
  };
}

const call = async (argv: string[], d: CliDeps = deps()) => {
  const lines: string[] = [];
  const code = await main(argv, (l) => lines.push(l), d);
  return { code, lines };
};

describe("cli", () => {
  it("plug-test runs the kill gate and fails when a point fails", async () => {
    const d = { ...deps(), plugTest: async (n: number) => ({ ok: n === 5, lines: [`plug-test: ${n} runs`] }) };
    expect(await call(["plug-test"], d)).toEqual({ code: 0, lines: ["plug-test: 5 runs"] });
    expect((await call(["plug-test", "--runs", "2"], d)).code).toBe(1);
    expect((await call(["plug-test", "--runs", "x"], d)).code).toBe(2);
  });
  it.each(["harvest"] as const)("%s is still a stub", async (cmd) => {
    expect(COMMANDS).toContain(cmd);
    expect(await call([cmd])).toEqual({ code: 0, lines: [`${cmd}: not implemented`] });
  });
  it("prints usage on no command (0) or an unknown one (2)", async () => {
    expect((await call([])).code).toBe(0);
    const bad = await call(["nope"]);
    expect(bad.code).toBe(2);
    expect(bad.lines[0]).toContain("Usage");
  });
  it("init-fork reports the PR", async () => {
    const seen: RunOpts[] = [];
    const r = await call(["init-fork", "--repo", "me/fork"], deps(undefined, seen));
    expect(r.lines).toEqual(["init-fork: PR https://x/pull/1"]);
    expect(seen[0]).toMatchObject({ owner: "me", sonarOrg: "org", sonarProjectKey: "key" });
  });
  it("passes the configured provider to preflight before invoking work", async () => {
    let runCalled = false;
    let preflightProfile = "";
    const bad: CliDeps = { ...deps(), env: { TIRION_SHELL_EXECUTION_LINEAGE: "active", TIRION_BUILD_PROVIDER_PROFILE: "chatgpt" }, preflight: async (profile) => { preflightProfile = profile; throw new Error("detected an active Tirion session; run this from a normal terminal, not inside a Tirion session"); }, run: async () => { runCalled = true; return report("merged"); } };
    const result = await call(["run", "--repo", "me/fork"], bad);
    expect(result.code).toBe(1);
    expect(result.lines.some((line) => line.includes("run this from a normal terminal, not inside a Tirion session"))).toBe(true);
    expect(preflightProfile).toBe("chatgpt");
    expect(runCalled).toBe(false);
  });
  it("refuses a run without an explicit provider profile before preflight", async () => {
    let preflightCalled = false;
    let runCalled = false;
    const d: CliDeps = { ...deps(), env: {}, preflight: async () => { preflightCalled = true; }, run: async () => { runCalled = true; return report("merged"); } };
    const result = await call(["run", "--repo", "me/fork"], d);
    expect(result).toEqual({ code: 2, lines: ["run: --provider-profile <profile> is required for run"] });
    expect(preflightCalled).toBe(false);
    expect(runCalled).toBe(false);
  });
  it("run exits 0 when merged, 3 when not, 0 when nothing to do", async () => {
    const argv = ["run", "--repo", "me/fork", "--max-items", "1"];
    expect((await call(argv, deps("merged"))).code).toBe(0);
    expect((await call(argv, deps("parked"))).code).toBe(3);
    expect((await call(argv, deps())).code).toBe(0);
  });
  it("maps usage errors to 2 and other errors to 1", async () => {
    expect((await call(["run"])).code).toBe(2);
    expect((await call(["run", "--repo", "a/b", "--max-items", "0"])).code).toBe(2);
    const boom: CliDeps = {
      ...deps(),
      run: async () => {
        throw new Error("boom");
      },
    };
    expect(await call(["run", "--repo", "a/b"], boom)).toEqual({ code: 1, lines: ["provider profile: chatgpt", "run: boom"] });
  });
  it("parses flags, with env fallbacks", () => {
    const o = commonOpts(["--repo", "me/f", "--provider-profile", "chatgpt", "--sonar-project", "k2", "--state-dir", "s", "--wait"], {});
    expect(o).toMatchObject({ repo: "me/f", owner: "me", providerProfile: "chatgpt", sonarProjectKey: "k2", stateDir: resolveStateDir("s"), wait: true, maxItems: 1, sonarOrg: "" });
  });
});
