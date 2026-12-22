import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** A symlink whose destination cannot be resolved (dangling or looping): where a write would land is unknown. */
export class UnresolvablePathError extends Error {}

function existsAsLink(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The real location `path` names, every symlink followed, even when its last parts do not exist yet
 * (a file about to be created): the nearest existing parent is resolved and the rest appended. A
 * dangling symlink throws, because writing "to it" would create a file wherever it points.
 */
export function realPathOf(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute); // native: also returns the on-disk letter case on macOS
  } catch {
    if (existsAsLink(absolute)) throw new UnresolvablePathError(`"${path}" is a symlink that does not resolve.`);
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(realPathOf(parent), basename(absolute));
  }
}

/** True when `candidate` is `root` or below it. Compares text only: pass {@link realPathOf} results. */
export function isAtOrInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
