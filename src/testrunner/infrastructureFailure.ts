import type { TestRunResult } from "./types.js";

/**
 * Phrases meaning the test framework could not reach (or even load a driver for) its database or
 * cache: the run says nothing about any test's flakiness, whatever exit code or parsed cases it has.
 * Matched case-insensitively against the run's combined output, so a test whose own failure message
 * contains one of these is also counted as infrastructure, never as a flaky result.
 */
export const CONNECTIVITY_ERROR_PHRASES = ["access denied", "connection refused", "could not find driver"] as const;

/**
 * - "connectivity": an Access denied / Connection refused / could not find driver error (halts the
 *   role after 3 in a row).
 * - "runner": exit code -1 (spawn error or timeout kill) or zero parsed cases: the framework never
 *   actually ran its tests (halts after 5 in a row).
 * - null: a real test round.
 */
export type InfrastructureFailureKind = "connectivity" | "runner";

export function infrastructureFailureKind(
  result: Pick<TestRunResult, "exitCode" | "cases" | "output">
): InfrastructureFailureKind | null {
  const output = result.output.toLowerCase();
  if (CONNECTIVITY_ERROR_PHRASES.some((phrase) => output.includes(phrase))) return "connectivity";
  if (result.exitCode === -1 || result.cases.length === 0) return "runner";
  return null;
}

/**
 * True when a `run()` call produced nothing usable about any test's flakiness (see
 * infrastructureFailureKind). Neither kind is "a test round": a caller must never feed it to
 * classify()'s round tally, or to the Verifier's pass/fail count, as a real pass or failure.
 */
export function isInfrastructureFailure(result: Pick<TestRunResult, "exitCode" | "cases" | "output">): boolean {
  return infrastructureFailureKind(result) !== null;
}
