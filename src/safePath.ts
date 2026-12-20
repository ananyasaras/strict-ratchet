import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export class PathError extends Error {}

/** True when `target` is `root` or lies below it, compared by path components (never by string prefix). */
export function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const canonicalRoot = (root: string): string => {
  try {
    return realpathSync(root);
  } catch {
    throw new PathError(`trusted root is not accessible: ${root}`);
  }
};

/**
 * A config file that must be an existing regular file inside `root`. The path is resolved against `root`,
 * canonicalised (symlinks followed) and only then checked for containment, before any read.
 */
export function resolveConfigFile(root: string, input: string): string {
  const base = canonicalRoot(root);
  const lexical = resolve(base, input);
  if (!isInside(base, lexical) && !isInside(resolve(root), lexical)) throw new PathError(`config must be inside ${base}: ${input}`);
  let real: string;
  try {
    real = realpathSync(lexical);
  } catch {
    throw new PathError(`config not found: ${input}`);
  }
  if (!isInside(base, real)) throw new PathError(`config must be inside ${base}: ${input}`);
  if (!statSync(real).isFile()) throw new PathError(`config is not a regular file: ${input}`);
  return real;
}

/**
 * A state directory inside `root`. It may not exist yet: then its nearest existing ancestor is canonicalised and
 * checked, and the missing components (which contain no `..` after resolution and no symlinks) are appended.
 */
export function resolveStateDirIn(root: string, input: string): string {
  const base = canonicalRoot(root);
  const wanted = resolve(base, input);
  if (!isInside(base, wanted) && !isInside(resolve(root), wanted)) throw new PathError(`state dir must be inside ${base}: ${input}`);
  const missing: string[] = [];
  let existing = wanted;
  for (;;) {
    try {
      lstatSync(existing);
      break;
    } catch {
      const parent = dirname(existing);
      if (parent === existing) throw new PathError(`state dir has no existing parent: ${input}`);
      missing.unshift(existing.slice(parent.length + 1));
      existing = parent;
    }
  }
  let real: string;
  try {
    real = realpathSync(existing);
  } catch {
    throw new PathError(`state dir path is a broken symlink: ${input}`);
  }
  if (!statSync(real).isDirectory()) throw new PathError(`state dir path is not a directory: ${input}`);
  const result = join(real, ...missing);
  if (!isInside(base, result)) throw new PathError(`state dir must be inside ${base}: ${input}`);
  return result;
}
