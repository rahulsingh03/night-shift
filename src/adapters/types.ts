import type { RunTestsOptions, TestRunResult } from "../testrunner/types.js";

export type WorkerRole = "hunter" | "fixer";

/**
 * The run-capability slice of {@link TestFrameworkAdapter}. Hunter, Fixer and the Verifier depend on
 * exactly this — never the full adapter — because claiming, classifying and verifying a task only
 * ever needs to run tests, not to detect a stack or prepare a worktree (that happens once, earlier,
 * at isolation-setup time). Any class with a matching `run()` satisfies this structurally, so the
 * existing `PestRunner` (unchanged) already is one with no wrapping required.
 */
export interface TestRunner {
  run(options: RunTestsOptions): Promise<TestRunResult>;
  /** The command line run() executes in `cwd`, with placeholders for what varies per round; logged once per role (round_template). */
  describeTemplate?(cwd: string): string;
}

/**
 * The patterns the Verifier's diff guard uses to catch a "fix" that only hides flakiness instead of
 * removing its cause: skipping/deleting the test, dropping assertions, or adding a sleep/retry.
 * `extractTestBody` isolates one named test's body so the guard's assertion/sleep counts are scoped
 * to the test that was actually fixed, not the whole file; a stack with no reliable way to find that
 * boundary may return the whole source unchanged (a coarser but still useful fallback).
 */
export interface CheatPatterns {
  readonly extractTestBody: (source: string, testName: string) => string | null;
  readonly skipPattern: RegExp;
  readonly assertionPattern: RegExp;
  readonly sleepOrRetryPattern: RegExp;
}

/**
 * One test framework's integration with Night Shift: how to tell a repo uses it, how to prepare a
 * freshly created worktree for it, how to run its tests and parse per-test results, what extra
 * environment it needs for per-role isolation, and what a cheating "fix" looks like in its syntax.
 * Drop (Laravel/Pest) is the first implementation (`PestAdapter`); `GenericCommandAdapter` and
 * `PytestAdapter` exist so a target stack is a configuration choice, not a code change.
 */
export interface TestFrameworkAdapter extends TestRunner {
  readonly name: string;
  /**
   * One-time, synchronous per-worktree preparation (e.g. a dependency-tree symlink, a generated
   * config file). Deliberately synchronous and install-free, mirroring the existing Pest adapter's
   * own design: Night Shift never runs a network install inside a worktree without the operator's
   * separate approval, so `setup()` only ever arranges what is already on disk.
   */
  setup(appPath: string): void;
  /** Extra environment this stack's test run needs for one role's isolation (merged into its env). */
  isolationEnv(role: WorkerRole): Record<string, string>;
  cheatPatterns(): CheatPatterns;
  /**
   * A fast startup smoke test ("pest --version", "pytest --version", ...) run once per worktree
   * before any worker starts, so a broken test runner (missing binary, bad PATH, wrong cwd) aborts
   * the whole run with one clear message instead of the Hunter/Fixer loop discovering it one
   * near-instant failed round at a time. `detail` on ok:false must be specific enough to act on.
   */
  checkAvailable(appPath: string): Promise<{ readonly ok: boolean; readonly detail: string }>;
}

/** A factory module for one adapter: can this repo use it, and build an instance configured for it. */
export interface TestFrameworkAdapterFactory<TOptions> {
  readonly name: string;
  detect(targetRepoPath: string, appSubdir: string): boolean;
  create(options: TOptions): TestFrameworkAdapter;
}
