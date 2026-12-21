/**
 * Exit code a worker process (Hunter or Fixer) uses to signal "I halted deliberately after
 * exhausting retries, and must never be restarted" — distinct from any other nonzero exit code,
 * which Supervisor.spawnRole's exit handler treats as an ordinary crash and restarts with
 * exponential backoff. A dedicated, unlikely-to-collide value rather than 1, so a worker's own
 * unrelated crash (which should still be retried) is never mistaken for a deliberate halt.
 */
export const WORKER_HALTED_EXIT_CODE = 42;

/**
 * Thrown by a worker's own main loop once it gives up — e.g. too many consecutive infrastructure
 * failures (see isInfrastructureFailure) — so the worker's entry point can set
 * `process.exitCode = WORKER_HALTED_EXIT_CODE` and exit, instead of looping forever or crashing
 * with a generic, retryable exit code.
 */
export class WorkerHaltedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerHaltedError";
  }
}
