import type { CheatPatterns, TestRunner } from "../adapters/types.js";
import {
  infrastructureEvidence,
  infrastructureFailureKind,
  isTestNotFound,
  type InfrastructureFailureKind,
} from "../testrunner/infrastructureFailure.js";
import { testId as buildTestId } from "../testrunner/junit.js";
import type { TestCaseResult, TestRunResult } from "../testrunner/types.js";
import { failingTestIds } from "./baseline.js";
import type { DiffGuardRejection } from "./diffGuard.js";
import { checkDiffGuard } from "./diffGuard.js";

export type VerifierFailureReason =
  | DiffGuardRejection
  | "isolated_run_failed"
  /** The target itself failed (or did not run) in a full-suite run, or the run failed with no failing test. */
  | "full_suite_run_failed"
  /** A test with no failure history in this run failed in a full-suite run: the fix broke something. */
  | "new_failure_outside_history"
  /** The target errored (an exception, not an assertion) or did not run, in a run and again in its one retry. */
  | "target_errored"
  | "test_not_found"
  /** A run never really ran the tests (DB/driver connectivity, spawn error, no cases): says nothing about the fix. */
  | "infrastructure_failure";

export interface VerifierResult {
  readonly ok: boolean;
  readonly reason?: VerifierFailureReason;
  readonly detail?: string;
  readonly isolatedRuns: number;
  readonly isolatedPasses: number;
  readonly fullSuiteRuns: number;
  readonly fullSuitePasses: number;
  /** Set only when reason is "infrastructure_failure". */
  readonly infrastructureKind?: InfrastructureFailureKind;
  /**
   * Known-broken tests (from the baseline) that failed during the full-suite stage and were excluded
   * from the verdict, for the report. Empty when no baseline was given or none of them failed.
   */
  readonly knownBrokenExcluded?: readonly string[];
  /** Tests known to be flaky (VerifierOptions.ignoredFlaky) that failed in the full-suite stage and were ignored. */
  readonly ignoredFlaky?: readonly string[];
  /** Full-suite runs in which the target itself passed. */
  readonly targetPasses?: number;
  /** The target's own status in each full-suite run made: passed, failed, error, skipped, or missing (it did not run). */
  readonly targetResults?: readonly string[];
  /** Runs repeated because the target errored or did not run (each at most once); shown as `error>passed` in targetResults. */
  readonly targetRetries?: number;
  /** False when the diff guard could not find the target in its source, so it checked nothing. */
  readonly guardChecked?: boolean;
}

export interface VerifierOptions {
  /** The target project's TestFrameworkAdapter (the Verifier only ever needs its run() capability). */
  readonly runner: TestRunner;
  /** The Fixer worktree's appPath: every run_tests call the Verifier makes is scoped to it. */
  readonly cwd: string;
  readonly isolatedRuns?: number;
  readonly fullSuiteRuns?: number;
  readonly timeoutMs?: number;
  /** Seeds for the full-suite random-order runs; defaults to a fixed, reproducible sequence. */
  readonly fullSuiteSeedBase?: number;
  /** The adapter's cheat-detection syntax for the diff guard; omit to keep Pest's own default. */
  readonly cheatPatterns?: CheatPatterns;
  /** The Fixer role's complete test-runner child env (workspace/roleEnv.ts); contains secrets, never logged. */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Tests that failed in every baseline run on the pinned commit (verifier/baseline.ts). When given,
   * a full-suite run passes if it has no failing case outside this set (exit code is ignored); the
   * test being fixed is never excluded, even if it is listed. When omitted, the strict rule applies:
   * every full-suite run must exit 0.
   */
  readonly knownBroken?: readonly string[];
  /**
   * Every other test with a failure history in this run (verifier/ignoreSet.ts): its failures in the
   * full suite say nothing about the fix. Asked again at every full-suite run with such a failure,
   * because the Hunter keeps finding tests while a fix is being verified. The target is never ignored.
   */
  readonly ignoredFlaky?: () => readonly string[];
}

const MAX_LISTED_FAILURES = 10;

/** The target raised an error instead of finishing, or was not in the run at all: it never really executed. */
function didNotExecute(target: TestCaseResult | undefined): boolean {
  return target === undefined || target.status === "error";
}

function sorted(names: ReadonlySet<string>): string[] {
  return [...names].sort((a, b) => a.localeCompare(b));
}

function infrastructureResult(
  result: TestRunResult,
  round: string,
  kind: InfrastructureFailureKind,
  counts: Pick<VerifierResult, "isolatedRuns" | "isolatedPasses" | "fullSuiteRuns" | "fullSuitePasses" | "targetRetries">,
  env: Readonly<Record<string, string>> | undefined
): VerifierResult {
  return {
    ok: false,
    reason: "infrastructure_failure",
    infrastructureKind: kind,
    detail: `${kind} failure: ${round} exit=${result.exitCode} cases=${result.cases.length} ${infrastructureEvidence(result, env)}`,
    ...counts,
  };
}

const DEFAULT_ISOLATED_RUNS = 50;
const DEFAULT_FULL_SUITE_RUNS = 10;
const DEFAULT_FULL_SUITE_SEED_BASE = 900_000;

/**
 * The plain-code gate the brief requires: not the agent's own say-so, code. After the Fixer agent
 * reports done, this runs the one fixed test `isolatedRuns` times in isolation and the whole
 * suite `fullSuiteRuns` times in random order, and only a 100% pass rate across every one of
 * those runs, combined with the diff guard finding no cheat, counts as a verified fix.
 *
 * Order of checks: the diff guard runs first, since it is instant and free; a diff that only
 * skips or guts the test is rejected before spending any time on 60 test runs.
 */
export class Verifier {
  constructor(private readonly options: VerifierOptions) {}

  async verify(testIdValue: string, beforeSource: string, afterSource: string): Promise<VerifierResult> {
    const zeroCounts = { isolatedRuns: 0, isolatedPasses: 0, fullSuiteRuns: 0, fullSuitePasses: 0 };
    const separatorIndex = testIdValue.lastIndexOf("::");
    const testName = separatorIndex === -1 ? testIdValue : testIdValue.slice(separatorIndex + 2);

    const diffGuard = checkDiffGuard(beforeSource, afterSource, testName, this.options.cheatPatterns);
    if (!diffGuard.ok) {
      return {
        ok: false,
        ...(diffGuard.rejection ? { reason: diffGuard.rejection } : {}),
        ...(diffGuard.detail ? { detail: diffGuard.detail } : {}),
        ...zeroCounts,
      };
    }
    return { ...(await this.verifyRuns(testIdValue)), guardChecked: diffGuard.checked !== false };
  }

  /** The test-running half of verify(), without the diff guard: used alone to re-check a committed fix. */
  async verifyRuns(testIdValue: string): Promise<VerifierResult> {
    const separatorIndex = testIdValue.lastIndexOf("::");
    const testName = separatorIndex === -1 ? testIdValue : testIdValue.slice(separatorIndex + 2);
    const filter = testName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const isolatedTarget = this.options.isolatedRuns ?? DEFAULT_ISOLATED_RUNS;
    let isolatedPasses = 0;
    let targetRetries = 0;
    for (let i = 0; i < isolatedTarget; i += 1) {
      const counts = { isolatedRuns: i + 1, isolatedPasses, fullSuiteRuns: 0, fullSuitePasses: 0, targetRetries };
      const runOnce = async (): Promise<{ readonly infra?: VerifierResult; readonly target?: TestCaseResult }> => {
        const result = await this.options.runner.run({
          cwd: this.options.cwd,
          filter,
          ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
          ...(this.options.env ? { env: this.options.env } : {}),
        });
        const isolatedInfraKind = infrastructureFailureKind(result);
        if (isolatedInfraKind && !isTestNotFound(result)) {
          return { infra: infrastructureResult(result, `isolated run ${i + 1}/${isolatedTarget}`, isolatedInfraKind, { ...counts, targetRetries }, this.options.env) };
        }
        const target = result.cases.find((testCase) => buildTestId(testCase) === testIdValue);
        return target ? { target } : {};
      };
      let run = await runOnce();
      if (run.infra) return run.infra;
      // Errored (an exception, not an assertion) or did not run at all: it never really executed. One retry.
      if (didNotExecute(run.target)) {
        targetRetries += 1;
        run = await runOnce();
        if (run.infra) return run.infra;
      }
      const matching = run.target;
      if (!matching) {
        return { ok: false, reason: "test_not_found", detail: `no case matched "${testIdValue}" by --filter="${filter}", twice.`, ...counts, targetRetries };
      }
      if (matching.status === "passed") {
        isolatedPasses += 1;
        continue;
      }
      const why = `isolated run ${i + 1}/${isolatedTarget} ${matching.status}: ${matching.message ?? "no message"}`;
      if (matching.status === "error") return { ok: false, reason: "target_errored", detail: `${why} (errored again on its retry)`, ...counts, targetRetries };
      return { ok: false, reason: "isolated_run_failed", detail: why, ...counts, targetRetries };
    }

    const fullSuiteTarget = this.options.fullSuiteRuns ?? DEFAULT_FULL_SUITE_RUNS;
    const seedBase = this.options.fullSuiteSeedBase ?? DEFAULT_FULL_SUITE_SEED_BASE;
    const knownBroken = this.options.knownBroken ? new Set(this.options.knownBroken.filter((id) => id !== testIdValue)) : null;
    const knownBrokenExcluded = new Set<string>();
    const ignoredFlaky = new Set<string>();
    const targetResults: string[] = [];
    let fullSuitePasses = 0;
    const report = (): Pick<VerifierResult, "knownBrokenExcluded" | "ignoredFlaky" | "targetPasses" | "targetResults" | "targetRetries"> => ({
      knownBrokenExcluded: sorted(knownBrokenExcluded),
      ignoredFlaky: sorted(ignoredFlaky),
      targetPasses: targetResults.filter((status) => status.endsWith("passed")).length,
      targetResults: [...targetResults],
      targetRetries,
    });
    for (let i = 0; i < fullSuiteTarget; i += 1) {
      const runOnce = async (): Promise<TestRunResult | VerifierResult> => {
        const result = await this.options.runner.run({
          cwd: this.options.cwd,
          randomOrderSeed: seedBase + i,
          ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
          ...(this.options.env ? { env: this.options.env } : {}),
        });
        const fullSuiteInfraKind = infrastructureFailureKind(result);
        if (!fullSuiteInfraKind) return result;
        return infrastructureResult(result, `full-suite run ${i + 1}/${fullSuiteTarget} seed=${seedBase + i}`, fullSuiteInfraKind, {
          isolatedRuns: isolatedTarget,
          isolatedPasses,
          fullSuiteRuns: i + 1,
          fullSuitePasses,
        }, this.options.env);
      };
      const targetIn = (run: TestRunResult): TestCaseResult | undefined => run.cases.find((testCase) => buildTestId(testCase) === testIdValue);
      let attempt = await runOnce();
      if ("ok" in attempt) return { ...attempt, ...report() };
      let firstStatus = "";
      // The target errored or did not run: the run says nothing about it yet. The same seed once more.
      if (didNotExecute(targetIn(attempt))) {
        targetRetries += 1;
        firstStatus = `${targetIn(attempt)?.status ?? "missing"}>`;
        attempt = await runOnce();
        if ("ok" in attempt) return { ...attempt, ...report() };
      }
      const result = attempt;
      // The target is judged on its own: it must pass in every run, whatever else fails around it.
      const target = targetIn(result);
      targetResults.push(`${firstStatus}${target?.status ?? "missing"}`);
      const others = [...failingTestIds(result.cases)].filter((id) => id !== testIdValue);
      for (const id of others) if (knownBroken?.has(id)) knownBrokenExcluded.add(id);
      const notBroken = others.filter((id) => !knownBroken?.has(id));
      // Recomputed for each run: a test the Hunter found a minute ago is in it now.
      const history = new Set(notBroken.length > 0 ? this.options.ignoredFlaky?.() : []);
      history.delete(testIdValue);
      for (const id of notBroken) if (history.has(id)) ignoredFlaky.add(id);
      const newFailures = notBroken.filter((id) => !history.has(id));

      const run = `full-suite random-order run ${i + 1}/${fullSuiteTarget} seed=${seedBase + i}`;
      const failed = (reason: VerifierFailureReason, why: string): VerifierResult => ({
        ok: false,
        reason,
        detail: `${run}: ${why}.`,
        isolatedRuns: isolatedTarget,
        isolatedPasses,
        fullSuiteRuns: i + 1,
        fullSuitePasses,
        ...report(),
      });
      if (target?.status !== "passed") {
        const again = firstStatus ? ", again on its retry" : "";
        const why = target ? `the target ${target.status}${again}: ${target.message ?? "no message"}` : `the target did not run${again}`;
        return failed(didNotExecute(target) ? "target_errored" : "full_suite_run_failed", why);
      }
      if (newFailures.length > 0) {
        const listed = newFailures.slice(0, MAX_LISTED_FAILURES).join(", ");
        const more = newFailures.length > MAX_LISTED_FAILURES ? ` (+${newFailures.length - MAX_LISTED_FAILURES} more)` : "";
        return failed("new_failure_outside_history", `${newFailures.length} test(s) with no failure history in this run failed: ${listed}${more}`);
      }
      // Without a baseline, a failing exit code must be explained by a failing test.
      if (!knownBroken && result.exitCode !== 0 && others.length === 0) {
        return failed("full_suite_run_failed", `exited ${result.exitCode} with no failing test`);
      }
      fullSuitePasses += 1;
    }

    return {
      ok: true,
      isolatedRuns: isolatedTarget,
      isolatedPasses,
      fullSuiteRuns: fullSuiteTarget,
      fullSuitePasses,
      ...report(),
    };
  }
}
