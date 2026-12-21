import type { CheatPatterns, TestRunner } from "../adapters/types.js";
import { testId as buildTestId } from "../testrunner/junit.js";
import type { DiffGuardRejection } from "./diffGuard.js";
import { checkDiffGuard } from "./diffGuard.js";

export type VerifierFailureReason =
  | DiffGuardRejection
  | "isolated_run_failed"
  | "full_suite_run_failed"
  | "test_not_found";

export interface VerifierResult {
  readonly ok: boolean;
  readonly reason?: VerifierFailureReason;
  readonly detail?: string;
  readonly isolatedRuns: number;
  readonly isolatedPasses: number;
  readonly fullSuiteRuns: number;
  readonly fullSuitePasses: number;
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

    const filter = testName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const isolatedTarget = this.options.isolatedRuns ?? DEFAULT_ISOLATED_RUNS;
    let isolatedPasses = 0;
    for (let i = 0; i < isolatedTarget; i += 1) {
      const result = await this.options.runner.run({
        cwd: this.options.cwd,
        filter,
        ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
      });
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
    let fullSuitePasses = 0;
    for (let i = 0; i < fullSuiteTarget; i += 1) {
      const result = await this.options.runner.run({
        cwd: this.options.cwd,
        randomOrderSeed: seedBase + i,
        ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
      });
      if (result.exitCode === 0) {
        fullSuitePasses += 1;
      } else {
        return {
          ok: false,
          reason: "full_suite_run_failed",
          detail: `full-suite random-order run ${i + 1}/${fullSuiteTarget} exited ${result.exitCode}.`,
          isolatedRuns: isolatedTarget,
          isolatedPasses,
          fullSuiteRuns: i + 1,
          fullSuitePasses,
        };
      }
    }

    return { ok: true, isolatedRuns: isolatedTarget, isolatedPasses, fullSuiteRuns: fullSuiteTarget, fullSuitePasses };
  }
}
