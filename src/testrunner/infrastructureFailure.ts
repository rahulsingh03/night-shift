import type { TestRunResult } from "./types.js";

/**
 * True when a `run()` call produced nothing usable about any test's flakiness: `exitCode === -1`
 * covers both a spawn error (ENOENT, EACCES, ...; spawnWithTimeout's own "error" handler sets this)
 * and a process killed by its own timeout with no exit code, while zero parsed cases covers a
 * process that "ran" (code 0 or otherwise) but never actually executed the target framework's own
 * tests — a fatal bootstrap/config error, a missing or wrong binary that still produced *some*
 * output, or junit.xml was simply never written. Neither is "a test round": nothing was learned,
 * so a caller must never feed it to classify()'s round tally or treat it as a real pass/fail.
 */
export function isInfrastructureFailure(result: Pick<TestRunResult, "exitCode" | "cases" | "output">): boolean {
  const infraPhrase = ['Access denied', 'Connection refused', 'could not find driver'].
    some((p) => result.output.includes(p));
  return result.exitCode === -1 || result.cases.length === 0 || infraPhrase;
}
