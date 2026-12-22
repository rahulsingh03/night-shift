import type { TallyRow } from "./HunterTallyStore.js";

export type Classification = "pending" | "ignore" | "flaky" | "broken";

export const MIN_ROUNDS = 10;

/** Fixed full-suite seeds a test that passes alone is checked on; consecutive, so a Verifier run from the first covers all. */
export const ORDER_CHECK_SEEDS = [700_000, 700_001, 700_002, 700_003, 700_004] as const;

/**
 * The brief's plain-code rule, verbatim: across 10+ runs on the same commit, a test that has at
 * least one pass AND at least one fail is flaky; always-failing is broken (report only, never
 * fixed); always-passing is ignored. Below 10 rounds there isn't enough evidence yet, so the
 * caller should keep running this test and ask again, not promote or drop it.
 */
export function classify(tally: Pick<TallyRow, "passed" | "failed">, minRounds: number = MIN_ROUNDS): Classification {
  const total = tally.passed + tally.failed;
  if (total < minRounds) return "pending";
  if (tally.passed > 0 && tally.failed > 0) return "flaky";
  if (tally.failed > 0) return "broken";
  return "ignore";
}
