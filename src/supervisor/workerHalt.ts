/**
 * Exit code a worker process (Hunter or Fixer) uses to signal "I halted deliberately after
 * exhausting retries, and must never be restarted" — distinct from any other nonzero exit code,
 * which Supervisor.spawnRole's exit handler treats as an ordinary crash and restarts with
 * exponential backoff. A dedicated, unlikely-to-collide value rather than 1, so a worker's own
 * unrelated crash (which should still be retried) is never mistaken for a deliberate halt.
 */
export const WORKER_HALTED_EXIT_CODE = 42;
/** Like {@link WORKER_HALTED_EXIT_CODE}, when the model provider rejected the API key: the run fails as model_key_rejected. */
export const MODEL_KEY_REJECTED_EXIT_CODE = 43;

const LAST_ERROR = "; lastError=";

/** A worker_halted event's detail: why it gave up, then the error text that led to it. */
export function haltDetail(reason: string, lastError: string): string {
  return `${reason}${LAST_ERROR}${lastError}`;
}

/** Splits what {@link haltDetail} built, for the end-of-run banner. */
export function parseHaltDetail(detail: string): { readonly reason: string; readonly lastError: string | null } {
  const at = detail.indexOf(LAST_ERROR);
  return at === -1 ? { reason: detail, lastError: null } : { reason: detail.slice(0, at), lastError: detail.slice(at + LAST_ERROR.length) };
}

/**
 * Thrown by a worker's own main loop once it gives up — e.g. too many consecutive infrastructure
 * failures (see isInfrastructureFailure) — so the worker's entry point can set
 * `process.exitCode` to its `exitCode` and exit, instead of looping forever or crashing
 * with a generic, retryable exit code.
 */
export class WorkerHaltedError extends Error {
  constructor(
    message: string,
    readonly exitCode: number = WORKER_HALTED_EXIT_CODE
  ) {
    super(message);
    this.name = "WorkerHaltedError";
  }
}

/** The model provider answered 401 or 403: a configuration error that ends the whole run at once. */
export class ModelKeyRejectedError extends WorkerHaltedError {
  constructor(
    /** Names the env var to fix, never the key. */
    message: string,
    /** The provider's own words, redacted. */
    readonly providerMessage: string
  ) {
    super(message, MODEL_KEY_REJECTED_EXIT_CODE);
    this.name = "ModelKeyRejectedError";
  }
}
