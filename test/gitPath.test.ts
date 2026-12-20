import { describe, expect, it } from "vitest";
import { GIT_PATH, GitPathError, resolveGit, type Entry, type GitPathDeps } from "../src/gitPath.js";

const DIR: Entry = { isFile: false, isDirectory: true, uid: 0, mode: 0o40755 };
const BIN: Entry = { isFile: true, isDirectory: false, uid: 0, mode: 0o100755 };

/** A tiny filesystem: explicit entries per path, optional symlinks. Every field is stated, no derived logic. */
function fs(entries: Record<string, Entry>, links: Record<string, string> = {}, over: Partial<GitPathDeps> = {}): GitPathDeps {
  return {
    platform: "linux",
    realpath: (p) => {
      const t = links[p] ?? p;
      if (!(t in entries)) throw new Error("ENOENT");
      return t;
    },
    stat: (p) => {
      const e = entries[p];
      if (!e) throw new Error("ENOENT");
      return e;
    },
    executable: () => true,
    ...over,
  };
}

const standard = (): Record<string, Entry> => ({ "/": DIR, "/usr": DIR, "/usr/bin": DIR, "/usr/bin/git": BIN });

describe("resolveGit", () => {
  it("accepts the standard root-owned installation", () => {
    expect(GIT_PATH).toBe("/usr/bin/git");
    expect(resolveGit(fs(standard()))).toBe("/usr/bin/git");
  });
  it("follows a symlink that stays under /usr and verifies its real chain", () => {
    const e = { ...standard(), "/usr/lib": DIR, "/usr/lib/git-core": DIR, "/usr/lib/git-core/git": BIN };
    expect(resolveGit(fs(e, { "/usr/bin/git": "/usr/lib/git-core/git" }))).toBe("/usr/lib/git-core/git");
  });
  it("refuses a symlink that leaves /usr", () => {
    const e = { ...standard(), "/home": DIR, "/home/u": DIR, "/home/u/git": BIN };
    expect(() => resolveGit(fs(e, { "/usr/bin/git": "/home/u/git" }))).toThrow(/outside/);
  });
  it("refuses a missing, non-file or non-executable git", () => {
    expect(() => resolveGit(fs({ "/": DIR }))).toThrow(/not found/);
    expect(() => resolveGit(fs({ ...standard(), "/usr/bin/git": DIR }))).toThrow(/not a regular file/);
    expect(() => resolveGit(fs(standard(), {}, { executable: () => false }))).toThrow(/not executable/);
    expect(() => resolveGit(fs(standard(), {}, { stat: () => { throw new Error("EACCES"); } }))).toThrow(/cannot inspect/);
  });
  it("refuses a git that is not root-owned or is writable by group or others", () => {
    expect(() => resolveGit(fs({ ...standard(), "/usr/bin/git": { ...BIN, uid: 1000 } }))).toThrow(/not owned by root/);
    expect(() => resolveGit(fs({ ...standard(), "/usr/bin/git": { ...BIN, mode: 0o100775 } }))).toThrow(/writable/);
    expect(() => resolveGit(fs({ ...standard(), "/usr/bin/git": { ...BIN, mode: 0o100757 } }))).toThrow(/writable/);
  });
  it("refuses any writable or foreign-owned parent directory", () => {
    for (const dir of ["/usr/bin", "/usr", "/"]) {
      expect(() => resolveGit(fs({ ...standard(), [dir]: { ...DIR, mode: 0o40775 } }))).toThrow(new RegExp(`${dir === "/" ? "/ " : dir + " "}is writable`));
      expect(() => resolveGit(fs({ ...standard(), [dir]: { ...DIR, uid: 1000 } }))).toThrow(/not owned by root/);
    }
    expect(() => resolveGit(fs({ ...standard(), "/usr/bin": { ...DIR, mode: 0o41777 } }))).toThrow(/writable/);
  });
  it("fails closed off Linux, with no PATH fallback", () => {
    for (const platform of ["win32", "darwin"] as const) {
      expect(() => resolveGit(fs(standard(), {}, { platform }))).toThrow(GitPathError);
    }
  });
  it("verifies the real host: accepted, or refused with a GitPathError", () => {
    try {
      expect(resolveGit()).toMatch(/^\/usr\//);
    } catch (e) {
      expect(e).toBeInstanceOf(GitPathError);
    }
  });
});
