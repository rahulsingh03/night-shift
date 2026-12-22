import { isAtOrInside, realPathOf } from "../config/realPath.js";

/** Thrown when Night Shift is about to run a process outside its own work root. */
export class ConfinementError extends Error {}

let configured: string | null = null;

/** Fixes this process's work root (.work). Called once by each entry point, before any git call or spawn. */
export function configureWorkRoot(path: string): void {
  configured = realPathOf(path);
}

/** The configured work root, symlinks resolved. Unset is an error, never "anywhere": the guard fails closed. */
export function workRoot(): string {
  if (configured === null) throw new ConfinementError("No work root is configured; refusing to run any process.");
  return configured;
}

/** Returns `cwd` unchanged, or throws unless it really is (symlinks resolved) the work root or below it. */
export function assertUnderWorkRoot(cwd: string): string {
  const root = workRoot();
  if (!isAtOrInside(root, realPathOf(cwd))) {
    throw new ConfinementError(`Refusing to run in "${cwd}": it is outside the work root "${root}".`);
  }
  return cwd;
}
