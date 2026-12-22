import { redactSecrets } from "./spawnWithTimeout.js";
import type { TestRunResult } from "./types.js";

const EVIDENCE_TAIL_LINES = 20;
const EVIDENCE_TAIL_CHARS = 800;

function tail(text: string, env: Readonly<Record<string, string>> | undefined): string {
  const lines = text.split("\n").slice(-EVIDENCE_TAIL_LINES).join("\n");
  return redactSecrets(lines.slice(-EVIDENCE_TAIL_CHARS), env);
}

/**
 * The evidence an infrastructure_failure event carries: the last 20 lines of stdout and of stderr
 * (PHPUnit/Pest print configuration errors such as a missing --configuration file to stdout, which
 * is why stderr alone came back empty in run-20261222-075613), each capped and with every
 * secret-looking value of the child env (DB_PASSWORD) redacted a second time.
 */
export function infrastructureEvidence(
  result: Pick<TestRunResult, "output" | "stderr" | "stdout">,
  env?: Readonly<Record<string, string>>
): string {
  return `stdoutTail=${JSON.stringify(tail(result.stdout ?? result.output, env))} stderrTail=${JSON.stringify(tail(result.stderr, env))}`;
}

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
