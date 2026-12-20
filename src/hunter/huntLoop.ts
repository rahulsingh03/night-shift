import type { HunterContext } from "./runHunter.js";
import { filterForTestId, runFullSuiteRound, runIsolatedRerun, selectIsolatedRerunCandidates } from "./runHunter.js";

export interface HuntCycleOptions {
  /** Deterministic across a resume: seeds are derived from this plus the cycle counter, never Math.random. */
  readonly baseSeed: number;
  readonly cycleNumber: number;
  /** How many isolated reruns to fit into one cycle; bounds the cycle's own duration. */
  readonly isolatedRerunsPerCycle?: number;
}

const DEFAULT_ISOLATED_RERUNS_PER_CYCLE = 3;

/**
 * One Hunter cycle: a full-suite round with a fresh seed, then up to N isolated reruns of the
 * tests closest to a verdict. Per the brief's "no padding" rule, a cycle that finds nothing to
 * isolate-rerun still did real work (the full-suite round), and the caller loops this forever
 * with a new seed each time — there is no sleep anywhere in this function.
 */
export async function runHuntCycle(ctx: HunterContext, options: HuntCycleOptions): Promise<void> {
  const seed = options.baseSeed + options.cycleNumber;
  ctx.events.write({ agent: "hunter", task: null, type: "cycle_started", detail: `cycle=${options.cycleNumber} seed=${seed}` });

  await runFullSuiteRound(ctx, seed);

  const limit = options.isolatedRerunsPerCycle ?? DEFAULT_ISOLATED_RERUNS_PER_CYCLE;
  const candidates = selectIsolatedRerunCandidates(ctx.tallies, ctx.queue, limit, ctx.minRounds);
  for (const testId of candidates) {
    await runIsolatedRerun(ctx, testId, filterForTestId(testId));
  }

  ctx.events.write({ agent: "hunter", task: null, type: "cycle_finished", detail: `cycle=${options.cycleNumber} isolatedReruns=${candidates.length}` });
}

/**
 * Runs cycles until `shouldStop()` says to stop (checked between cycles, never mid-cycle, so a
 * deadline or budget cap takes effect at a clean boundary). `cycleNumber` starts from
 * `startCycleNumber`, which a resumed run sets to continue the seed sequence instead of repeating
 * seeds an earlier process already used.
 */
export async function runHuntLoop(
  ctx: HunterContext,
  baseSeed: number,
  shouldStop: () => boolean,
  startCycleNumber = 0,
  isolatedRerunsPerCycle?: number
): Promise<number> {
  let cycleNumber = startCycleNumber;
  while (!shouldStop()) {
    await runHuntCycle(ctx, { baseSeed, cycleNumber, ...(isolatedRerunsPerCycle !== undefined ? { isolatedRerunsPerCycle } : {}) });
    cycleNumber += 1;
  }
  return cycleNumber;
}
