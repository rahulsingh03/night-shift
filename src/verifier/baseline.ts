import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TestRunner } from "../adapters/types.js";
import { infrastructureFailureKind, type InfrastructureFailureKind } from "../testrunner/infrastructureFailure.js";
import { testId as buildTestId } from "../testrunner/junit.js";
import type { TestCaseResult, TestRunResult } from "../testrunner/types.js";

export const DEFAULT_BASELINE_RUNS = 3;
export const DEFAULT_BASELINE_SEED_BASE = 800_000;

/**
 * The full suite's own failures on the pinned commit, before any fix: tests that failed in every
 * one of the baseline runs are known_broken (environment problems the Fixer cannot be blamed for,
 * e.g. ~17 tests in drop2's worktree), and are excluded from the Verifier's full-suite verdict.
 */
export interface SuiteBaseline {
  readonly baseCommit: string;
  readonly seeds: readonly number[];
  readonly knownBroken: readonly string[];
  readonly createdAt: string;
}

export type BaselineOutcome =
  | { readonly ok: true; readonly baseline: SuiteBaseline; readonly cached: boolean }
  | { readonly ok: false; readonly result: TestRunResult; readonly kind: InfrastructureFailureKind };

export interface BaselineOptions {
  readonly runner: TestRunner;
  readonly cwd: string;
  readonly baseCommit: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly runs?: number;
  readonly seedBase?: number;
  /** Where the baseline is cached for the run (runs/<run-id>/fixer-baseline.json); omit to never cache. */
  readonly cachePath?: string;
  readonly clock?: () => Date;
}

/** failed and error both count; skipped is not a failure. */
export function failingTestIds(cases: readonly TestCaseResult[]): Set<string> {
  return new Set(cases.filter((c) => c.status === "failed" || c.status === "error").map((c) => buildTestId(c)));
}

/** A cached baseline, only if it was computed for this exact base commit (else null). */
export function loadCachedBaseline(path: string, baseCommit: string): SuiteBaseline | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as SuiteBaseline;
    return parsed.baseCommit === baseCommit && Array.isArray(parsed.knownBroken) ? parsed : null;
  } catch {
    return null; // a corrupt cache is recomputed, never trusted
  }
}

/**
 * Returns the run's cached baseline, or computes it: the full suite `runs` times (default 3) with
 * different random-order seeds on the current (pinned) checkout, intersecting each run's failures.
 * Any run that is an infrastructure failure aborts without caching, so a broken environment is
 * never recorded as "everything is known_broken".
 */
export async function ensureSuiteBaseline(options: BaselineOptions): Promise<BaselineOutcome> {
  if (options.cachePath) {
    const cached = loadCachedBaseline(options.cachePath, options.baseCommit);
    if (cached) return { ok: true, baseline: cached, cached: true };
  }

  const runs = options.runs ?? DEFAULT_BASELINE_RUNS;
  const seedBase = options.seedBase ?? DEFAULT_BASELINE_SEED_BASE;
  const seeds = Array.from({ length: runs }, (_, i) => seedBase + i);
  const failingPerRun: Set<string>[] = [];
  for (const seed of seeds) {
    const result = await options.runner.run({
      cwd: options.cwd,
      randomOrderSeed: seed,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    const kind = infrastructureFailureKind(result);
    if (kind) return { ok: false, result, kind };
    failingPerRun.push(failingTestIds(result.cases));
  }
  const [first, ...rest] = failingPerRun;
  const alwaysFailing = [...(first ?? [])].filter((id) => rest.every((failing) => failing.has(id)));

  const baseline: SuiteBaseline = {
    baseCommit: options.baseCommit,
    seeds,
    knownBroken: alwaysFailing.sort((a, b) => a.localeCompare(b)),
    createdAt: (options.clock ?? (() => new Date()))().toISOString(),
  };
  if (options.cachePath) {
    mkdirSync(dirname(options.cachePath), { recursive: true });
    writeFileSync(options.cachePath, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  }
  return { ok: true, baseline, cached: false };
}
