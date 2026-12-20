import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";

export class GitPathError extends Error {}

/** The one git we run. Supported hosts are Linux (WSL Ubuntu, GitHub Actions ubuntu-latest); there is no PATH lookup. */
export const GIT_PATH = "/usr/bin/git";

/** A resolved git must live under this prefix: a symlink leading elsewhere is refused. */
const TRUSTED_PREFIX = "/usr/";

export interface Entry {
  isFile: boolean;
  isDirectory: boolean;
  uid: number;
  mode: number;
}

export interface GitPathDeps {
  platform: NodeJS.Platform;
  realpath: (path: string) => string;
  stat: (path: string) => Entry;
  executable: (path: string) => boolean;
}

const real: GitPathDeps = {
  platform: process.platform,
  realpath: (p) => realpathSync(p),
  stat: (p) => {
    const s = statSync(p);
    return { isFile: s.isFile(), isDirectory: s.isDirectory(), uid: s.uid, mode: s.mode };
  },
  executable: (p) => {
    try {
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
};

const GROUP_OR_OTHER_WRITE = 0o022;

/** The verified absolute path of git. Throws, never falls back to PATH. */
export function resolveGit(deps: GitPathDeps = real): string {
  if (deps.platform !== "linux") {
    throw new GitPathError(`git path verification supports Linux only (got ${deps.platform}); refusing to run git`);
  }
  let target: string;
  try {
    target = deps.realpath(GIT_PATH);
  } catch {
    throw new GitPathError(`git not found at ${GIT_PATH}`);
  }
  if (!target.startsWith(TRUSTED_PREFIX)) throw new GitPathError(`${GIT_PATH} resolves to ${target}, outside ${TRUSTED_PREFIX}`);
  const inspect = (p: string): Entry => {
    try {
      return deps.stat(p);
    } catch {
      throw new GitPathError(`cannot inspect ${p}`);
    }
  };
  const file = inspect(target);
  if (!file.isFile) throw new GitPathError(`${target} is not a regular file`);
  if (!deps.executable(target)) throw new GitPathError(`${target} is not executable`);
  const chain = [target];
  for (let p = dirname(target); ; p = dirname(p)) {
    chain.push(p);
    if (p === dirname(p)) break;
  }
  for (const p of chain) {
    const e = p === target ? file : inspect(p);
    if (p !== target && !e.isDirectory) throw new GitPathError(`${p} is not a directory`);
    if (e.uid !== 0) throw new GitPathError(`${p} is not owned by root`);
    if ((e.mode & GROUP_OR_OTHER_WRITE) !== 0) throw new GitPathError(`${p} is writable by group or others`);
  }
  return target;
}
