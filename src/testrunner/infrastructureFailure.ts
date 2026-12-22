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
 * - "missing_binary": the test command itself could not be started (not found, or refused).
 * - "runner": any other exit code -1 (a timeout kill) or zero parsed cases: the framework never
 *   actually ran its tests. Tied to what was being run, not to the environment.
 * - null: a real test round.
 */
export type InfrastructureFailureKind = "connectivity" | "missing_binary" | "runner";

/** Environment-level failures would hit any test: only these count toward a worker's halt. */
export function isEnvironmentFailure(kind: InfrastructureFailureKind): boolean {
  return kind !== "runner";
}

const MISSING_BINARY = /\[spawn refused\]|\[spawn error\] .{0,500}\bENOENT\b/;
const SHELL_COMMAND_NOT_FOUND = 127;
/** Pest: "No tests found."; PHPUnit: "No tests executed!"; pytest: "no tests ran". */
const NO_TESTS = /\bno tests (?:found|executed|ran)\b/i;

/**
 * True when the framework ran fine but had no test matching the filter. For a single-test run that is
 * a fact about that test (renamed, removed, or outside the configured suites), not an infrastructure
 * failure. A full-suite run with no tests stays a "runner" failure: callers only ask this for one test.
 */
export function isTestNotFound(result: Pick<TestRunResult, "exitCode" | "cases" | "output" | "timedOut">): boolean {
  return !result.timedOut && result.exitCode !== -1 && infrastructureFailureKind(result) === "runner" && NO_TESTS.test(result.output);
}

export function infrastructureFailureKind(
  result: Pick<TestRunResult, "exitCode" | "cases" | "output">
): InfrastructureFailureKind | null {
  const output = result.output.toLowerCase();
  if (CONNECTIVITY_ERROR_PHRASES.some((phrase) => output.includes(phrase))) return "connectivity";
  if (result.exitCode === -1 && MISSING_BINARY.test(result.output)) return "missing_binary";
  if (result.exitCode === SHELL_COMMAND_NOT_FOUND && result.cases.length === 0) return "missing_binary";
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
