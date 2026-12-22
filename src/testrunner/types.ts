/** One test case's outcome from a single run, as read from the JUnit XML PHPUnit/Pest writes. */
export type TestCaseStatus = "passed" | "failed" | "error" | "skipped";

export interface TestCaseResult {
  /** Fully-qualified name, e.g. "Tests\\Feature\\Http\\ReservationStatusTest::it reports ...". */
  readonly name: string;
  readonly classname: string;
  readonly status: TestCaseStatus;
  /** Failure/error message, truncated; absent for passed/skipped. */
  readonly message?: string;
  /** Absolute source file PHPUnit reported for this case, when present in the JUnit XML. */
  readonly file?: string;
}

export interface TestRunResult {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly cases: readonly TestCaseResult[];
  /** Truncated combined stdout+stderr, for a failure's evidence (never the full raw dump). */
  readonly output: string;
  readonly durationMs: number;
  /** The exact command line run (binary + args, or the shell command for GenericCommandAdapter): diagnostic evidence for an infrastructure failure. */
  readonly command: string;
  /** Stderr only (not combined with stdout), truncated the same way as `output`; lets a caller log just the last N lines on an infrastructure failure. */
  readonly stderr: string;
  /** Stdout only, truncated like `output`; set by every built-in adapter (PHPUnit reports config errors here). */
  readonly stdout?: string;
}

export interface RunTestsOptions {
  /** The appPath (composer root: phpunit.xml, tests/) inside a role's worktree. */
  readonly cwd: string;
  /** Randomize test order with this seed; omit to run in declared order. */
  readonly randomOrderSeed?: number;
  /** Run only this one test (PHPUnit --filter syntax: a test name or Class::method). */
  readonly filter?: string;
  readonly timeoutMs?: number;
  /** The complete child env for this run (the role's isolation values over the inherited env); see workspace/roleEnv.ts. */
  readonly env?: Readonly<Record<string, string>>;
}
