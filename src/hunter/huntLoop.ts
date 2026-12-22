import { haltDetail, ModelKeyRejectedError, WorkerHaltedError } from "../supervisor/workerHalt.js";
import { isInfrastructureFailure } from "../testrunner/infrastructureFailure.js";
import type { HunterContext } from "./runHunter.js";
import {
  confirmSuspectedFlaky,
  filterForTestId,
  hypothesizeForConfirmed,
  InfrastructureFailureError,
  type PostProcessingOutcome,
  runFullSuiteRound,
  runIsolatedRerun,
  selectIsolatedRerunCandidates,
  selectSuspectedFlaky,
} from "./runHunter.js";

export interface HuntCycleOptions {
  /** Deterministic across a resume: seeds are derived from this plus the cycle counter, never Math.random. */
  readonly baseSeed: number;
  readonly cycleNumber: number;
  /** How many isolated reruns to fit into one cycle; bounds the cycle's own duration. */
  readonly isolatedRerunsPerCycle?: number;
  /** How many suspected-flaky tests to confirm (state reset + isolated reruns) per cycle. */
  readonly confirmationsPerCycle?: number;
}

const DEFAULT_ISOLATED_RERUNS_PER_CYCLE = 3;
const DEFAULT_CONFIRMATIONS_PER_CYCLE = 2;

/**
 * One Hunter cycle: a full-suite round with a fresh seed, then up to N isolated reruns of the
 * tests closest to a verdict. Per the brief's "no padding" rule, a cycle that finds nothing to
 * isolate-rerun still did real work (the full-suite round), and the caller loops this forever
 * with a new seed each time — there is no sleep anywhere in this function.
 */
export async function runHuntCycle(ctx: HunterContext, options: HuntCycleOptions): Promise<PostProcessingOutcome> {
  const seed = options.baseSeed + options.cycleNumber;
  ctx.events.write({ agent: "hunter", task: null, type: "cycle_started", detail: `cycle=${options.cycleNumber} seed=${seed}` });

  await runFullSuiteRound(ctx, seed);

  const limit = options.isolatedRerunsPerCycle ?? DEFAULT_ISOLATED_RERUNS_PER_CYCLE;
  const candidates = selectIsolatedRerunCandidates(ctx.tallies, ctx.queue, limit, ctx.minRounds);
  for (const testId of candidates) {
    await runIsolatedRerun(ctx, testId, filterForTestId(testId));
  }

  // Suspected flaky -> confirmed only if it still both passes and fails after a state reset.
  const suspects = selectSuspectedFlaky(ctx.tallies, ctx.queue, options.confirmationsPerCycle ?? DEFAULT_CONFIRMATIONS_PER_CYCLE, ctx.minRounds);
  const confirmed: string[] = [];
  for (const testId of suspects) {
    const verdict = await confirmSuspectedFlaky(ctx, testId);
    if (verdict === "flaky" || verdict === "order_dependent") confirmed.push(testId);
  }
  const postProcessing = await hypothesizeForConfirmed(confirmed, ctx.queue, ctx.tallies, ctx.agent, ctx.events);

  ctx.events.write({ agent: "hunter", task: null, type: "cycle_finished", detail: `cycle=${options.cycleNumber} isolatedReruns=${candidates.length}` });
  return postProcessing;
}

export interface HuntLoopOptions {
  /** Floor on how often a new cycle may start, regardless of outcome: stops a near-instant failing
   *  runner from hot-looping even before backoff kicks in. Default 1000ms, per the brief. */
  readonly minCycleIntervalMs?: number;
  /** Consecutive infrastructure failures (never a real test round) before the worker halts. */
  readonly maxConsecutiveInfraFailures?: number;
  /** Consecutive database/driver connectivity failures (Access denied, Connection refused, could not find driver) before the worker halts. */
  readonly maxConsecutiveConnectivityFailures?: number;
  /** Consecutive unexpected errors (a cycle or a task's post-processing threw) before the worker halts. */
  readonly maxConsecutiveCycleErrors?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  /** Injectable for tests, so backoff/the minimum interval can be asserted without real delay. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly clock?: () => number;
}

const DEFAULT_MIN_CYCLE_INTERVAL_MS = 1_000;
const DEFAULT_MAX_CONSECUTIVE_INFRA_FAILURES = 5;
export const DEFAULT_MAX_CONSECUTIVE_CONNECTIVITY_FAILURES = 3;
export const DEFAULT_MAX_CONSECUTIVE_CYCLE_ERRORS = 5;
const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs cycles until `shouldStop()` says to stop (checked between cycles, never mid-cycle, so a
 * deadline or budget cap takes effect at a clean boundary). `cycleNumber` starts from
 * `startCycleNumber`, which a resumed run sets to continue the seed sequence instead of repeating
 * seeds an earlier process already used.
 *
 * A cycle that throws InfrastructureFailureError (never a real test round — see runHunter.ts) is
 * not retried at once: each consecutive failure backs off exponentially (capped), and once
 * `maxConsecutiveInfraFailures` is reached in a row, the worker halts for good (a `worker_halted`
 * event, then a thrown WorkerHaltedError) rather than hot-looping forever on a broken test runner.
 * Any real test run in between resets the counters. Failures tied to one test (a timeout, a filter
 * matching nothing) never get here: only the environment, or the whole suite not running, does. Every cycle, successful or not, is also
 * floored at `minCycleIntervalMs` apart, so even a runner that fails near-instantly cannot spin.
 *
 * Any other error (a queue state-machine error, a bug in post-processing) never kills the worker:
 * it is logged as `cycle_error` and the loop continues. Only `maxConsecutiveCycleErrors` (5) in a
 * row, with no successful cycle or task post-processing in between, halt the worker. The exception is
 * a rejected model key, which halts it at once.
 */
export async function runHuntLoop(
  ctx: HunterContext,
  baseSeed: number,
  shouldStop: () => boolean,
  startCycleNumber = 0,
  isolatedRerunsPerCycle?: number,
  options: HuntLoopOptions = {}
): Promise<number> {
  const minCycleIntervalMs = options.minCycleIntervalMs ?? DEFAULT_MIN_CYCLE_INTERVAL_MS;
  const maxConsecutiveInfraFailures = options.maxConsecutiveInfraFailures ?? DEFAULT_MAX_CONSECUTIVE_INFRA_FAILURES;
  const maxConsecutiveConnectivityFailures =
    options.maxConsecutiveConnectivityFailures ?? DEFAULT_MAX_CONSECUTIVE_CONNECTIVITY_FAILURES;
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const sleep = options.sleep ?? defaultSleep;
  const clock = options.clock ?? Date.now;

  let cycleNumber = startCycleNumber;
  let consecutiveInfraFailures = 0;
  let consecutiveConnectivityFailures = 0;
  let consecutiveCycleErrors = 0;
  const maxConsecutiveCycleErrors = options.maxConsecutiveCycleErrors ?? DEFAULT_MAX_CONSECUTIVE_CYCLE_ERRORS;
  const halt = (reason: string, lastError: string): never => {
    ctx.events.write({ agent: "hunter", task: null, type: "worker_halted", detail: haltDetail(reason, lastError) });
    throw new WorkerHaltedError(reason);
  };
  const countCycleErrors = (count: number, cause: string): void => {
    consecutiveCycleErrors += count;
    if (consecutiveCycleErrors >= maxConsecutiveCycleErrors) halt(`halted after ${consecutiveCycleErrors} consecutive cycle errors`, cause);
  };
  const cycleCtx: HunterContext = {
    ...ctx,
    runner: {
      run: async (runOptions) => {
        const result = await ctx.runner.run(runOptions);
        if (!isInfrastructureFailure(result)) {
          consecutiveInfraFailures = 0;
          consecutiveConnectivityFailures = 0;
        }
        return result;
      },
    },
  };
  while (!shouldStop()) {
    const cycleStartedAt = clock();
    try {
      const post = await runHuntCycle(cycleCtx, { baseSeed, cycleNumber, ...(isolatedRerunsPerCycle !== undefined ? { isolatedRerunsPerCycle } : {}) });
      consecutiveInfraFailures = 0;
      consecutiveConnectivityFailures = 0;
      ctx.soak?.cycleFinished();
      if (post.errors > 0 && post.succeeded === 0) countCycleErrors(post.errors, post.lastError ?? "task post-processing failed");
      else consecutiveCycleErrors = 0;
    } catch (error) {
      if (error instanceof ModelKeyRejectedError) {
        ctx.events.write({ agent: "hunter", task: null, type: "worker_halted", detail: haltDetail(error.message, error.providerMessage) });
      }
      if (error instanceof WorkerHaltedError) throw error;
      if (!(error instanceof InfrastructureFailureError)) {
        // Unexpected (e.g. a queue state-machine error): logged and survived, never fatal on its own.
        const message = error instanceof Error ? error.message : String(error);
        ctx.events.write({ agent: "hunter", task: null, type: "cycle_error", detail: `cycle=${cycleNumber} ${message}` });
        countCycleErrors(1, message);
        cycleNumber += 1;
        const elapsed = clock() - cycleStartedAt;
        if (elapsed < minCycleIntervalMs) await sleep(minCycleIntervalMs - elapsed);
        continue;
      }
      consecutiveInfraFailures += 1;
      consecutiveConnectivityFailures = error.kind === "connectivity" ? consecutiveConnectivityFailures + 1 : 0;
      if (consecutiveConnectivityFailures >= maxConsecutiveConnectivityFailures) {
        halt(`halted after ${consecutiveConnectivityFailures} consecutive database connectivity failures (Access denied / Connection refused / could not find driver)`, error.detail);
      }
      if (consecutiveInfraFailures >= maxConsecutiveInfraFailures) {
        halt(`halted after ${consecutiveInfraFailures} consecutive infrastructure failures`, error.detail);
      }
      const backoffMs = Math.min(baseBackoffMs * 2 ** (consecutiveInfraFailures - 1), maxBackoffMs);
      await sleep(backoffMs);
    }
    cycleNumber += 1;

    const elapsedMs = clock() - cycleStartedAt;
    if (elapsedMs < minCycleIntervalMs) {
      await sleep(minCycleIntervalMs - elapsedMs);
    }
  }
  return cycleNumber;
}
