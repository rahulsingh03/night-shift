import { isAbsolute, relative, resolve } from "node:path";

export class PathSandboxError extends Error {}

/**
 * Resolves `requestedPath` against `root` and throws PathSandboxError if the result would land
 * outside `root` (via `..`, an absolute path elsewhere, or a symlink is not checked here — callers
 * that must resist symlink escapes should realpath the result themselves after any file exists).
 * Used by every tool an agent can call, so a path argument the model invents can never reach
 * outside the one worktree that tool was built for.
 */
export function resolveSandboxedPath(root: string, requestedPath: string): string {
  const absoluteRoot = resolve(root);
  const target = isAbsolute(requestedPath) ? resolve(requestedPath) : resolve(absoluteRoot, requestedPath);
  const rel = relative(absoluteRoot, target);
  if (rel === "") return target; // the root itself
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new PathSandboxError(`"${requestedPath}" resolves outside the sandbox root ${absoluteRoot}.`);
  }
  return target;
}

/** Path segments a write may never touch, anywhere in the relative path. */
const FORBIDDEN_WRITE_SEGMENTS = [".git", "vendor", "node_modules"];
/** Basenames a write may never target, by themselves regardless of directory. */
const FORBIDDEN_WRITE_BASENAME = /^\.env(\..+)?$/;

/**
 * Like {@link resolveSandboxedPath}, but for the Fixer's write_file tool: additionally refuses any
 * path under .git/ or vendor/, or named .env / .env.testing / .env.example, per the brief's safety
 * rule that the Fixer may never touch Drop's git history, its shared dependency tree, or the
 * environment files Night Shift itself manages.
 */
export function assertWritablePath(root: string, requestedPath: string): string {
  const target = resolveSandboxedPath(root, requestedPath);
  const rel = relative(resolve(root), target);
  const segments = rel.split(/[\\/]/).filter((segment) => segment.length > 0);
  const forbiddenSegment = segments.find((segment) => FORBIDDEN_WRITE_SEGMENTS.includes(segment));
  if (forbiddenSegment) {
    throw new PathSandboxError(`"${requestedPath}" touches a forbidden path component: ${forbiddenSegment}`);
  }
  const basename = segments.at(-1) ?? "";
  if (FORBIDDEN_WRITE_BASENAME.test(basename)) {
    throw new PathSandboxError(`"${requestedPath}" targets a forbidden file: ${basename}`);
  }
  return target;
}
