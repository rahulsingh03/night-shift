import { haltDetail, ModelKeyRejectedError } from "../supervisor/workerHalt.js";
import { runFixerStep, type FixerStepResult } from "./regressionWatch.js";
import type { FixerContext } from "./runFixer.js";

/** How long to wait before checking the queue again when nothing is claimable: a genuine idle wait, not padding. */
const IDLE_POLL_MS = 2_000;
const BASE_BACKOFF_MS = 2_000;
export const MAX_BACKOFF_MS = 60_000;
/** fixer_waiting_for_infrastructure is logged at most this often. */
export const WAITING_LOG_INTERVAL_MS = 60_000;
const MAX_REASON_CHARS = 400;
/** Waits are slept in slices this long, so a stop request is not left waiting for a whole backoff. */
const SLICE_MS = 1_000;

export interface FixLoopOptions {
  /** Test injection points. */
  readonly step?: (ctx: FixerContext) => Promise<FixerStepResult>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly clock?: () => number;
}

/**
 * The Fixer worker's loop: one step after another until `shouldStop()`. Infrastructure failures in a
 * row back off exponentially, up to a minute. During an outage it claims nothing (a claim would run
 * the agent, and spend tokens, only to fail the same way) until the services answer again. A rejected
 * model key ends the loop at once: it is logged as worker_halted and rethrown.
 */
export async function runFixLoop(ctx: FixerContext, shouldStop: () => boolean, options: FixLoopOptions = {}): Promise<void> {
  const step = options.step ?? runFixerStep;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const clock = options.clock ?? Date.now;

  const wait = async (ms: number): Promise<void> => {
    const until = clock() + ms;
    for (let left = ms; left > 0 && !shouldStop(); left = until - clock()) await sleep(Math.min(left, SLICE_MS));
  };

  let failuresInARow = 0;
  const nextBackoff = (): number => {
    failuresInARow += 1;
    return Math.min(BASE_BACKOFF_MS * 2 ** (failuresInARow - 1), MAX_BACKOFF_MS);
  };

  let lastLoggedAt = Number.NEGATIVE_INFINITY;
  const waitForInfrastructure = async (reason: string): Promise<void> => {
    const backoffMs = nextBackoff();
    if (clock() - lastLoggedAt >= WAITING_LOG_INTERVAL_MS) {
      lastLoggedAt = clock();
      const detail = `retryInMs=${backoffMs} reason=${reason.slice(0, MAX_REASON_CHARS)}`;
      ctx.events.write({ agent: "fixer", task: null, type: "fixer_waiting_for_infrastructure", detail });
    }
    await wait(backoffMs);
  };

  let inOutage = false;
  while (!shouldStop()) {
    if (inOutage) {
      const probed = await ctx.infrastructure?.probe();
      if (probed && !probed.ok) {
        await waitForInfrastructure(probed.detail);
        continue;
      }
      inOutage = false;
    }

    ctx.queue.reclaimExpiredLeases();
    const result = await step(ctx).catch((error: unknown) => {
      if (error instanceof ModelKeyRejectedError) {
        ctx.events.write({ agent: "fixer", task: null, type: "worker_halted", detail: haltDetail(error.message, error.providerMessage) });
      }
      throw error;
    });
    if (result.outcome === "waiting_for_infrastructure") {
      inOutage = true;
      await waitForInfrastructure(result.detail ?? "no detail");
    } else if (result.infrastructureKind) {
      await wait(nextBackoff());
    } else if (result.outcome === "no_task") {
      await wait(IDLE_POLL_MS);
    } else {
      failuresInARow = 0;
    }
  }
}
