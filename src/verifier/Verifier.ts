import type { CheatPatterns, TestRunner } from "../adapters/types.js";
import {
  infrastructureEvidence,
  infrastructureFailureKind,
  isTestNotFound,
  type InfrastructureFailureKind,
} from "../testrunner/infrastructureFailure.js";
import { testId as buildTestId } from "../testrunner/junit.js";
import type { TestRunResult } from "../testrunner/types.js";
import { failingTestIds } from "./baseline.js";
import type { DiffGuardRejection } from "./diffGuard.js";
import { checkDiffGuard } from "./diffGuard.js";

export type VerifierFailureReason =
  | DiffGuardRejection
  | "isolated_run_failed"
  | "full_suite_run_failed"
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
   * Other tests known to fail on their own: a full-suite run whose only failures are these (or
   * known_broken) passes. The test being fixed is never ignored, even if listed. Asked again at each
   * failing run, because the Hunter keeps confirming tests while a fix is being verified.
   */
  readonly ignoredFlaky?: () => readonly string[];
}

const MAX_LISTED_FAILURES = 10;

function sorted(names: ReadonlySet<string>): string[] {
  return [...names].sort((a, b) => a.localeCompare(b));
}

function infrastructureResult(
  result: TestRunResult,
  round: string,
  kind: InfrastructureFailureKind,
  counts: Pick<VerifierResult, "isolatedRuns" | "isolatedPasses" | "fullSuiteRuns" | "fullSuitePasses">,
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
    return this.verifyRuns(testIdValue);
  }

  /** The test-running half of verify(), without the diff guard: used alone to re-check a committed fix. */
  async verifyRuns(testIdValue: string): Promise<VerifierResult> {
    const separatorIndex = testIdValue.lastIndexOf("::");
    const testName = separatorIndex === -1 ? testIdValue : testIdValue.slice(separatorIndex + 2);
    const filter = testName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const isolatedTarget = this.options.isolatedRuns ?? DEFAULT_ISOLATED_RUNS;
    let isolatedPasses = 0;
    for (let i = 0; i < isolatedTarget; i += 1) {
      const result = await this.options.runner.run({
        cwd: this.options.cwd,
        filter,
        ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
        ...(this.options.env ? { env: this.options.env } : {}),
      });
      const isolatedInfraKind = infrastructureFailureKind(result);
      if (isolatedInfraKind && !isTestNotFound(result)) {
        return infrastructureResult(
          result,
          `isolated run ${i + 1}/${isolatedTarget}`,
          isolatedInfraKind,
          { isolatedRuns: i + 1, isolatedPasses, fullSuiteRuns: 0, fullSuitePasses: 0 },
          this.options.env
        );
      }
      const matching = result.cases.find((testCase) => buildTestId(testCase) === testIdValue);
      if (!matching) {
        return {
          ok: false,
          reason: "test_not_found",
          detail: `no case matched "${testIdValue}" by --filter="${filter}".`,
          isolatedRuns: i + 1,
          isolatedPasses,
          fullSuiteRuns: 0,
          fullSuitePasses: 0,
        };
      }
      if (matching.status === "passed") {
        isolatedPasses += 1;
      } else {
        return {
          ok: false,
          reason: "isolated_run_failed",
          detail: `isolated run ${i + 1}/${isolatedTarget} ${matching.status}: ${matching.message ?? "no message"}`,
          isolatedRuns: i + 1,
          isolatedPasses,
          fullSuiteRuns: 0,
          fullSuitePasses: 0,
        };
      }
    }

    const fullSuiteTarget = this.options.fullSuiteRuns ?? DEFAULT_FULL_SUITE_RUNS;
    const seedBase = this.options.fullSuiteSeedBase ?? DEFAULT_FULL_SUITE_SEED_BASE;
    const knownBroken = this.options.knownBroken ? new Set(this.options.knownBroken.filter((id) => id !== testIdValue)) : null;
    const knownBrokenExcluded = new Set<string>();
    const ignoredFlaky = new Set<string>();
    let fullSuitePasses = 0;
    for (let i = 0; i < fullSuiteTarget; i += 1) {
      const result = await this.options.runner.run({
        cwd: this.options.cwd,
        randomOrderSeed: seedBase + i,
        ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
        ...(this.options.env ? { env: this.options.env } : {}),
      });
      const fullSuiteInfraKind = infrastructureFailureKind(result);
      if (fullSuiteInfraKind) {
        return infrastructureResult(result, `full-suite run ${i + 1}/${fullSuiteTarget} seed=${seedBase + i}`, fullSuiteInfraKind, {
          isolatedRuns: isolatedTarget,
          isolatedPasses,
          fullSuiteRuns: i + 1,
          fullSuitePasses,
        }, this.options.env);
      }
      const failing = [...failingTestIds(result.cases)];
      for (const id of failing) if (knownBroken?.has(id)) knownBrokenExcluded.add(id);
      const notBroken = failing.filter((id) => !knownBroken?.has(id));
      const flakyNow = new Set(notBroken.length > 0 ? this.options.ignoredFlaky?.() : []);
      flakyNow.delete(testIdValue);
      for (const id of notBroken) if (flakyNow.has(id)) ignoredFlaky.add(id);
      const unexpected = notBroken.filter((id) => !flakyNow.has(id));
      // Without a baseline the exit code decides, unless every failure behind it is an ignored one.
      const passed = knownBroken ? unexpected.length === 0 : result.exitCode === 0 || (failing.length > 0 && unexpected.length === 0);
      if (passed) {
        fullSuitePasses += 1;
      } else {
        const why = knownBroken
          ? `${unexpected.length} failure(s) outside known_broken: ${unexpected.slice(0, MAX_LISTED_FAILURES).join(", ")}`
          : `exited ${result.exitCode}`;
        return {
          ok: false,
          reason: "full_suite_run_failed",
          detail: `full-suite random-order run ${i + 1}/${fullSuiteTarget} ${why}.`,
          isolatedRuns: isolatedTarget,
          isolatedPasses,
          fullSuiteRuns: i + 1,
          fullSuitePasses,
          knownBrokenExcluded: sorted(knownBrokenExcluded),
          ignoredFlaky: sorted(ignoredFlaky),
        };
      }
    }

    return {
      ok: true,
      isolatedRuns: isolatedTarget,
      isolatedPasses,
      fullSuiteRuns: fullSuiteTarget,
      fullSuitePasses,
      knownBrokenExcluded: sorted(knownBrokenExcluded),
      ignoredFlaky: sorted(ignoredFlaky),
    };
  }
}
