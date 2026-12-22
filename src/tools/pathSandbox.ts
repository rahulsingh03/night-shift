import { relative, resolve } from "node:path";
import { isAtOrInside, realPathOf, UnresolvablePathError } from "../config/realPath.js";

export type DenialReason = "protected_repo" | "outside_worktree" | "unresolvable_symlink" | "forbidden_path";

/** A path an agent asked for and may not have. Its message goes back to the model, so it holds no absolute path. */
export class PathSandboxError extends Error {
  constructor(
    message: string,
    readonly reason: DenialReason,
    /** The requested path relative to the worktree, for the tool_denied event. */
    readonly relativePath: string
  ) {
    super(message);
  }
}

/**
 * Resolves `requestedPath` against `root`, follows every symlink, and returns the real path. Throws
 * PathSandboxError when that lands outside `root` ('..', an absolute path elsewhere, a symlink out) or
 * inside one of `deniedRoots`. Used by every tool an agent can call, so a path the model invents can
 * never reach outside the one worktree that tool was built for.
 */
export function resolveSandboxedPath(root: string, requestedPath: string, deniedRoots: readonly string[] = []): string {
  const target = resolve(root, requestedPath);
  const relativePath = relative(resolve(root), target) || ".";
  let realTarget: string;
  try {
    realTarget = realPathOf(target);
  } catch (error) {
    if (!(error instanceof UnresolvablePathError)) throw error;
    throw new PathSandboxError(`"${relativePath}" is a symlink that does not resolve.`, "unresolvable_symlink", relativePath);
  }
  if (deniedRoots.some((denied) => isAtOrInside(realPathOf(denied), realTarget))) {
    throw new PathSandboxError(`"${relativePath}" is inside a protected repo.`, "protected_repo", relativePath);
  }
  if (!isAtOrInside(realPathOf(root), realTarget)) {
    throw new PathSandboxError(`"${relativePath}" resolves outside this worktree.`, "outside_worktree", relativePath);
  }
  return realTarget;
}

/** Path segments a write may never touch, anywhere in the relative path. Lower case: macOS ignores case. */
const FORBIDDEN_WRITE_SEGMENTS = [".git", "vendor", "node_modules"];
/** Basenames a write may never target, whatever their directory. */
const FORBIDDEN_WRITE_BASENAME = /^(?:\.env.*|phpunit\.nightshift\.xml)$/;

function forbiddenPart(relativePath: string): string | null {
  const segments = relativePath.toLowerCase().split(/[\\/]/).filter((segment) => segment.length > 0);
  const basename = segments.at(-1) ?? "";
  return segments.find((segment) => FORBIDDEN_WRITE_SEGMENTS.includes(segment)) ?? (FORBIDDEN_WRITE_BASENAME.test(basename) ? basename : null);
}

/**
 * Like {@link resolveSandboxedPath}, but for writes: additionally refuses .git, vendor/, node_modules/,
 * any .env* file and phpunit.nightshift.xml, both as named and as reached through a symlink. The Fixer
 * may never touch git's data, shared dependencies, or the files Night Shift itself manages.
 */
export function assertWritablePath(root: string, requestedPath: string, deniedRoots: readonly string[] = []): string {
  const realTarget = resolveSandboxedPath(root, requestedPath, deniedRoots);
  const relativePath = relative(resolve(root), resolve(root, requestedPath)) || ".";
  const forbidden = forbiddenPart(relativePath) ?? forbiddenPart(relative(realPathOf(root), realTarget));
  if (forbidden) throw new PathSandboxError(`"${relativePath}" may not be written (${forbidden}).`, "forbidden_path", relativePath);
  return realTarget;
}
