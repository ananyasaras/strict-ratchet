import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main, type CliDeps } from "../src/cli.js";
import { PROJECT_ROOT } from "../src/config.js";
import type { NightOpts } from "../src/night.js";
import { isInside, PathError, resolveConfigFile, resolveStateDirIn } from "../src/safePath.js";

/** A project root with a config, a state dir, and an outside directory holding a secret file. */
function world() {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "sp-")));
  const root = join(top, "proj");
  const outside = join(top, "outside");
  const sibling = join(top, "proj-evil"); // shares the string prefix "proj"
  for (const d of [root, join(root, "runs", "state"), join(root, "cfg"), outside, sibling]) mkdirSync(d, { recursive: true });
  writeFileSync(join(root, "repos.yaml"), "forks:\n  - repo: a/b\n");
  writeFileSync(join(root, "cfg", "other.yaml"), "forks:\n  - repo: c/d\n");
  writeFileSync(join(outside, "secret.yaml"), "x");
  writeFileSync(join(sibling, "repos.yaml"), "x");
  symlinkSync(outside, join(root, "link-out"));
  symlinkSync(join(outside, "secret.yaml"), join(root, "secret-link.yaml"));
  symlinkSync(join(root, "cfg"), join(root, "link-in"));
  symlinkSync(join(top, "nowhere"), join(root, "dangling"));
  return { top, root, outside, sibling };
}

describe("isInside", () => {
  it("compares path components, not string prefixes", () => {
    expect(isInside("/a/proj", "/a/proj")).toBe(true);
    expect(isInside("/a/proj", "/a/proj/x/y")).toBe(true);
    expect(isInside("/a/proj", "/a/proj-evil")).toBe(false);
    expect(isInside("/a/proj", "/a/proj/../x")).toBe(false);
    expect(isInside("/a/proj", "/b")).toBe(false);
  });
});

describe("resolveConfigFile", () => {
  const w = world();
  it("accepts the default and a legitimate custom config, relative or absolute inside the root", () => {
    expect(resolveConfigFile(w.root, "repos.yaml")).toBe(join(w.root, "repos.yaml"));
    expect(resolveConfigFile(w.root, "cfg/other.yaml")).toBe(join(w.root, "cfg", "other.yaml"));
    expect(resolveConfigFile(w.root, join(w.root, "cfg", "other.yaml"))).toBe(join(w.root, "cfg", "other.yaml"));
    expect(resolveConfigFile(w.root, "link-in/other.yaml")).toBe(join(w.root, "cfg", "other.yaml"));
  });
  it("rejects traversal, absolute paths outside, and prefix-confusion paths", () => {
    expect(() => resolveConfigFile(w.root, "../outside/secret.yaml")).toThrow(/inside/);
    expect(() => resolveConfigFile(w.root, "cfg/../../outside/secret.yaml")).toThrow(/inside/);
    expect(() => resolveConfigFile(w.root, join(w.outside, "secret.yaml"))).toThrow(/inside/);
    expect(() => resolveConfigFile(w.root, "/etc/passwd")).toThrow(PathError);
    expect(() => resolveConfigFile(w.root, "../proj-evil/repos.yaml")).toThrow(/inside/);
    expect(() => resolveConfigFile(w.root, join(w.sibling, "repos.yaml"))).toThrow(/inside/);
  });
  it("rejects symlinks that lead outside, missing files, directories and a broken root", () => {
    expect(() => resolveConfigFile(w.root, "secret-link.yaml")).toThrow(/inside/);
    expect(() => resolveConfigFile(w.root, "link-out/secret.yaml")).toThrow(/inside/);
    expect(() => resolveConfigFile(w.root, "missing.yaml")).toThrow(/not found/);
    expect(() => resolveConfigFile(w.root, "dangling")).toThrow(/not found/);
    expect(() => resolveConfigFile(w.root, "cfg")).toThrow(/regular file/);
    expect(() => resolveConfigFile(join(w.top, "no-root"), "repos.yaml")).toThrow(/trusted root/);
  });
});

describe("resolveStateDirIn", () => {
  const w = world();
  it("accepts the default, an existing dir and a not-yet-existing one under an existing parent", () => {
    expect(resolveStateDirIn(w.root, "runs/state")).toBe(join(w.root, "runs", "state"));
    expect(resolveStateDirIn(w.root, "runs/new/deeper")).toBe(join(w.root, "runs", "new", "deeper"));
    expect(resolveStateDirIn(w.root, join(w.root, "runs", "abs-new"))).toBe(join(w.root, "runs", "abs-new"));
    expect(resolveStateDirIn(w.root, "link-in/fresh")).toBe(join(w.root, "cfg", "fresh"));
  });
  it("rejects traversal, absolute paths outside and prefix-confusion paths, existing or not", () => {
    expect(() => resolveStateDirIn(w.root, "../outside")).toThrow(/inside/);
    expect(() => resolveStateDirIn(w.root, "../outside/new")).toThrow(/inside/);
    expect(() => resolveStateDirIn(w.root, "runs/../../outside/new")).toThrow(/inside/);
    expect(() => resolveStateDirIn(w.root, "/tmp/elsewhere")).toThrow(PathError);
    expect(() => resolveStateDirIn(w.root, "/etc")).toThrow(/inside/);
    expect(() => resolveStateDirIn(w.root, "../proj-evil/state")).toThrow(/inside/);
    expect(() => resolveStateDirIn(w.root, join(w.sibling, "state"))).toThrow(/inside/);
  });
  it("rejects symlink escapes, broken symlinks, regular files and a broken root", () => {
    expect(() => resolveStateDirIn(w.root, "link-out")).toThrow(/inside/);
    expect(() => resolveStateDirIn(w.root, "link-out/new")).toThrow(/inside/);
    expect(() => resolveStateDirIn(w.root, "dangling")).toThrow(/broken symlink/);
    expect(() => resolveStateDirIn(w.root, "repos.yaml")).toThrow(/not a directory/);
    expect(() => resolveStateDirIn(w.root, "repos.yaml/sub")).toThrow(/not a directory/);
    expect(() => resolveStateDirIn(join(w.top, "no-root"), "x")).toThrow(/trusted root/);
  });
});

describe("night command paths", () => {
  const call = async (argv: string[]) => {
    const lines: string[] = [];
    let seen: NightOpts | undefined;
    const deps: CliDeps = {
      env: {},
      initFork: async () => ({ prUrl: undefined, skipped: true }),
      run: async () => ({ fork: "x", items: [], reasons: {} }),
      night: async (o) => {
        seen = o;
        return ["night: ok"];
      },
    };
    const code = await main(["night", ...argv], (l) => lines.push(l), deps);
    return { code, lines, seen };
  };
  it("keeps the documented behaviour: default config and state dir, custom in-project state dir", async () => {
    const d = await call([]);
    expect(d.code).toBe(0);
    expect(d.seen?.stateDir).toBe(join(realpathSync(PROJECT_ROOT), "runs", "state"));
    expect(d.seen?.forks).toHaveLength(2);
    const c = await call(["--config", "repos.yaml", "--state-dir", "runs/state-test-new"]);
    expect(c.code).toBe(0);
    expect(c.seen?.stateDir).toBe(join(realpathSync(PROJECT_ROOT), "runs", "state-test-new"));
  });
  it("refuses traversal and absolute paths for both arguments before anything runs", async () => {
    for (const a of [["--config", "../repos.yaml"], ["--config", "/etc/passwd"], ["--state-dir", "../x"], ["--state-dir", "/tmp/x"], ["--state-dir", "runs/../../x"]]) {
      const r = await call(a);
      expect(r.code).toBe(2);
      expect(r.seen).toBeUndefined();
      expect(r.lines[0]).toMatch(/inside/);
    }
  });
});
