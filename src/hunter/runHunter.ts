import type { TestRunner } from "../adapters/types.js";
import type { EventLog } from "../events/EventLog.js";
import {
  infrastructureEvidence,
  infrastructureFailureKind,
  type InfrastructureFailureKind,
} from "../testrunner/infrastructureFailure.js";
import { testId as buildTestId } from "../testrunner/junit.js";
import type { RunTestsOptions, TestCaseResult, TestRunResult } from "../testrunner/types.js";
import { QueueStore } from "../queue/QueueStore.js";
import type { Classification } from "./classify.js";
import { classify, MIN_ROUNDS } from "./classify.js";
import { HunterTallyStore } from "./HunterTallyStore.js";
import { measuredFlakeRate, measuredNotesLine } from "./flakeMeasurement.js";
import type { SoakMonitor } from "./soak.js";
import type { HunterAgent } from "./HunterAgent.js";

/**
 * Thrown when a run_tests call produced nothing usable about any test's flakiness — a spawn error,
 * exit code -1, or zero parsed cases (see isInfrastructureFailure). Never "a test round": the
 * caller (huntLoop.ts) must count this toward its own consecutive-failure backoff/halt, not feed
 * it to applyObservations() or classify()'s round tally.
 */
export class InfrastructureFailureError extends Error {
  constructor(
    message: string,
    readonly result: TestRunResult,
    readonly kind: InfrastructureFailureKind = "runner"
  ) {
    super(message);
    this.name = "InfrastructureFailureError";
  }
}

/**
 * Logs the one event an infrastructure failure gets — command, cwd, exit code, and the last 20
 * lines of stderr only (never stdout, which can be large and is usually irrelevant to "why didn't
 * this even start") — then returns the error for the caller to throw. A single call site for both
 * runFullSuiteRound and runIsolatedRerun keeps that "logged once, with these exact fields" contract
 * in one place.
 */
function logInfrastructureFailure(ctx: HunterContext, result: TestRunResult, kind: InfrastructureFailureKind): InfrastructureFailureError {
  ctx.events.write({
    agent: "hunter",
    task: null,
    type: "infrastructure_failure",
    detail: `kind=${kind} command=${result.command} cwd=${ctx.cwd} exit=${result.exitCode} cases=${result.cases.length} ${infrastructureEvidence(result, ctx.childEnv)}`,
  });
  return new InfrastructureFailureError(
    `test runner failed (${kind}): exit=${result.exitCode} cases=${result.cases.length}`,
    result,
    kind
  );
}

export interface HunterContext {
  /** The target project's TestFrameworkAdapter (Hunter only ever needs its run() capability). */
  readonly runner: TestRunner;
  /** The Hunter worktree's appPath (the target project's own root inside it): every run_tests call here is scoped to it. */
  readonly cwd: string;
  readonly queue: QueueStore;
  readonly tallies: HunterTallyStore;
  readonly agent: HunterAgent;
  readonly events: EventLog;
  readonly minRounds?: number;
  readonly timeoutMs?: number;
  /**
   * The per-role test database name Night Shift configured for this worktree (its .env.testing
   * DB_DATABASE), logged on round_started. A name only -- never a username or password.
   */
  readonly configuredDbName?: string;
  /** The role's complete test-runner child env (workspace/roleEnv.ts); contains secrets, never logged. */
  readonly childEnv?: Readonly<Record<string, string>>;
  /**
   * Resets this role's state (its own Redis DB flushed, its own database migrate:fresh'ed; see
   * supervisor/roleStateReset.ts) before a suspected-flaky test's confirmation reruns. Omitted for a
   * target with no known reset (non-Laravel): confirmation then runs without one and logs that.
   */
  readonly resetState?: () => Promise<{ readonly ok: boolean; readonly detail: string }>;
  /** Isolated reruns after the reset, per suspected test (default {@link DEFAULT_CONFIRMATION_RUNS}). */
  readonly confirmationRuns?: number;
  /**
   * Total reruns allowed (the first `confirmationRuns` included) for a test whose earlier failure
   * did not reproduce in those first ones (default {@link DEFAULT_ADAPTIVE_CONFIRMATION_RUNS}).
   */
  readonly adaptiveConfirmationRuns?: number;
  /** Detects a quiet queue and reports on the soak phase; omitted in tests that don't need it. */
  readonly soak?: SoakMonitor;
}

export const DEFAULT_CONFIRMATION_RUNS = 10;
export const DEFAULT_ADAPTIVE_CONFIRMATION_RUNS = 50;

/** Logs what a round is about to run: role, cwd, command and configured DB name. Never credentials. */
function logRoundStarted(
  ctx: HunterContext,
  options: RunTestsOptions,
  mode: "full_suite" | "isolated" | "confirmation",
  task: string | null
): void {
  const command = ctx.runner.describeCommand?.(options) ?? "<adapter does not describe its command>";
  ctx.events.write({
    agent: "hunter",
    task,
    type: "round_started",
    detail: `role=hunter mode=${mode} cwd=${ctx.cwd} command=${command} configuredDb=${ctx.configuredDbName ?? "unknown"}`,
  });
}

/**
 * "suspected_flaky": the accumulated rounds have both a pass and a fail (classify() says flaky), but
 * the test is only confirmed after the post-reset reruns (confirmSuspectedFlaky). Its tally is kept
 * and it stays a candidate until then.
 */
export interface AppliedOutcome {
  readonly testId: string;
  readonly classification: Exclude<Classification, "flaky" | "pending"> | "suspected_flaky";
}

/** failed and error both count as a failure for the flaky/broken/ignore rule; skipped is not evidence. */
function normalizeStatus(status: TestCaseResult["status"]): "passed" | "failed" | null {
  if (status === "skipped") return null;
  return status === "passed" ? "passed" : "failed";
}

/**
 * Applies one round's observed cases to the queue and tally store: registers a never-seen test as
 * a candidate, records its pass/fail, and — once classify() has enough rounds to decide — confirms
 * it flaky, marks it broken, or starts ignoring it. A test already past "candidate" in the queue
 * (confirmed, fixing, fixed, needs_human or broken by an earlier run) is skipped entirely, per the
 * brief's "the Hunter skips tests already past candidate" rule, so Hunter never fights the Fixer
 * over state and never redoes work a previous run already finished.
 *
 * Confirmed-flaky tests are returned for the caller to run the (async) hypothesis step on; their
 * tally entry is deleted only after that step reads the evidence, so a caller that never calls it
 * for some reason does not lose the failure-message sample.
 */
export function applyObservations(
  cases: readonly TestCaseResult[],
  queue: QueueStore,
  tallies: HunterTallyStore,
  minRounds: number = MIN_ROUNDS
): AppliedOutcome[] {
  const outcomes: AppliedOutcome[] = [];
  for (const testCase of cases) {
    const status = normalizeStatus(testCase.status);
    if (status === null) continue;

    const testIdValue = buildTestId(testCase);
    const existingTask = queue.getByTestId(testIdValue);
    if (existingTask && existingTask.state !== "candidate") continue;
    if (!existingTask) queue.registerCandidate(testIdValue);

    const tally = tallies.record(testIdValue, status, testCase.message);
    const classification = classify(tally, minRounds);
    if (classification === "pending") continue;

    if (classification === "flaky") {
      // Suspected only: confirmed (or ruled unstable_environment) after a state reset, by
      // confirmSuspectedFlaky. The tally stays, so the evidence survives until then.
      outcomes.push({ testId: testIdValue, classification: "suspected_flaky" });
      continue;
    }
    if (classification === "broken") {
      queue.markBroken(testIdValue, `always failed across ${tally.passed + tally.failed} rounds`);
    }
    tallies.delete(testIdValue); // broken, or "ignore" (always passed): stop tracking, never promote
    outcomes.push({ testId: testIdValue, classification });
  }
  return outcomes;
}

/** How a hypothesis step's per-task post-processing went, for the hunt loop's error streak. */
export interface PostProcessingOutcome {
  /** Tasks whose post-processing finished (recorded, or skipped because the task moved on). */
  readonly succeeded: number;
  /** Tasks whose post-processing threw; each was logged as `cycle_error` and skipped. */
  readonly errors: number;
}

/**
 * Runs the Hunter agent's hypothesis step for each newly confirmed test, then clears its tally.
 * The hypothesis is optional context: the Fixer may already have claimed the task, in which case
 * it is appended to the notes (fixing) or skipped with `hypothesis_skipped` (any later state).
 * An unexpected error for one task is logged as `cycle_error` and the next task still runs; it
 * never escapes to kill the worker (the hunt loop counts the errors toward its halt).
 */
export async function hypothesizeForConfirmed(
  confirmedTestIds: readonly string[],
  queue: QueueStore,
  tallies: HunterTallyStore,
  agent: HunterAgent,
  events: EventLog
): Promise<PostProcessingOutcome> {
  let succeeded = 0;
  let errors = 0;
  for (const testIdValue of confirmedTestIds) {
    try {
      const tally = tallies.get(testIdValue);
      const task = queue.getByTestId(testIdValue);
      if (!tally || !task) continue;
      const hypothesis = await agent.hypothesize({
        testId: testIdValue,
        flakeRate: task.flakeRate ?? 0,
        failureMessages: tally.messages,
      });
      // Always through recordHypothesis: it strips any model-written rate and keeps the measured line.
      const result = queue.recordHypothesis(testIdValue, hypothesis);
      tallies.delete(testIdValue);
      if (result.recorded) {
        const recorded = result.task;
        events.write({
          agent: "hunter",
          task: testIdValue,
          type: "confirmed_flaky",
          detail: `state=${result.state} flakeRate=${recorded.flakeRate ?? "unmeasured"} category=${recorded.category ?? "unknown"} notes=${recorded.notes ?? ""}`,
        });
      } else {
        events.write({
          agent: "hunter",
          task: testIdValue,
          type: "hypothesis_skipped",
          detail: `state=${result.state}: the task moved on before its hypothesis was recorded`,
        });
      }
      succeeded += 1;
    } catch (error) {
      errors += 1;
      const message = error instanceof Error ? error.message : String(error);
      events.write({ agent: "hunter", task: testIdValue, type: "cycle_error", detail: `stage=hypothesis ${message}` });
    }
  }
  return { succeeded, errors };
}

/** Runs the full suite once with the given random seed, applies observations, and hypothesizes. */
export async function runFullSuiteRound(ctx: HunterContext, seed: number): Promise<AppliedOutcome[]> {
  const runOptions: RunTestsOptions = {
    cwd: ctx.cwd,
    randomOrderSeed: seed,
    ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
    ...(ctx.childEnv ? { env: ctx.childEnv } : {}),
  };
  logRoundStarted(ctx, runOptions, "full_suite", null);
  const phase = ctx.soak?.isSoaking ? " phase=soak" : "";
  const started = Date.now();
  const result = await ctx.runner.run(runOptions);
  const fullSuiteInfraKind = infrastructureFailureKind(result);
  if (fullSuiteInfraKind) {
    throw logInfrastructureFailure(ctx, result, fullSuiteInfraKind);
  }
  ctx.events.write({
    agent: "hunter",
    task: null,
    type: "round_finished",
    detail: `mode=full_suite seed=${seed} exit=${result.exitCode} cases=${result.cases.length} durationMs=${Date.now() - started}${phase}`,
  });

  const outcomes = applyObservations(result.cases, ctx.queue, ctx.tallies, ctx.minRounds);
  for (const brokenId of outcomes.filter((o) => o.classification === "broken").map((o) => o.testId)) {
    ctx.events.write({ agent: "hunter", task: brokenId, type: "marked_broken", detail: "always failed; report only" });
  }
  return outcomes;
}

/** Runs exactly one test in isolation (no random order contention from other tests) for more evidence. */
export async function runIsolatedRerun(ctx: HunterContext, testIdValue: string, filter: string): Promise<AppliedOutcome | null> {
  const task = ctx.queue.getByTestId(testIdValue);
  if (task && task.state !== "candidate") return null; // already past candidate; nothing to do

  const runOptions: RunTestsOptions = {
    cwd: ctx.cwd,
    filter,
    ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
    ...(ctx.childEnv ? { env: ctx.childEnv } : {}),
  };
  logRoundStarted(ctx, runOptions, "isolated", testIdValue);
  const result = await ctx.runner.run(runOptions);
  const isolatedInfraKind = infrastructureFailureKind(result);
  if (isolatedInfraKind) {
    throw logInfrastructureFailure(ctx, result, isolatedInfraKind);
  }
  const matching = result.cases.find((testCase) => buildTestId(testCase) === testIdValue);
  ctx.events.write({
    agent: "hunter",
    task: testIdValue,
    type: "round_finished",
    detail: `mode=isolated status=${matching?.status ?? "not_found"}`,
  });
  if (!matching) return null;

  const outcomes = applyObservations([matching], ctx.queue, ctx.tallies, ctx.minRounds);
  const [outcome] = outcomes;
  if (!outcome) return null;
  if (outcome.classification === "broken") {
    ctx.events.write({ agent: "hunter", task: outcome.testId, type: "marked_broken", detail: "always failed; report only" });
  }
  return outcome;
}

/**
 * Tests worth re-running in isolation right now: seen at least once, still undecided, ordered so
 * the ones closest to a verdict (the most rounds already observed) go first — that reaches a
 * decision with the fewest additional runs. Capped at `limit` per call, since the brief's "no
 * padding" rule means each Hunter cycle should do a bounded, real amount of work, not everything
 * pending at once.
 */
export function selectIsolatedRerunCandidates(
  tallies: HunterTallyStore,
  queue: QueueStore,
  limit: number,
  minRounds: number = MIN_ROUNDS
): string[] {
  return tallies
    .listAll()
    .filter((tally) => {
      const total = tally.passed + tally.failed;
      if (total === 0 || total >= minRounds) return false;
      const task = queue.getByTestId(tally.testId);
      return !task || task.state === "candidate";
    })
    .sort((a, b) => b.passed + b.failed - (a.passed + a.failed))
    .slice(0, limit)
    .map((tally) => tally.testId);
}

/** Candidate tests whose accumulated rounds already say flaky, awaiting post-reset confirmation (most failures first). */
export function selectSuspectedFlaky(
  tallies: HunterTallyStore,
  queue: QueueStore,
  limit: number,
  minRounds: number = MIN_ROUNDS
): string[] {
  return tallies
    .listAll()
    .filter((tally) => {
      if (classify(tally, minRounds) !== "flaky") return false;
      const task = queue.getByTestId(tally.testId);
      return !task || task.state === "candidate";
    })
    .sort((a, b) => b.failed - a.failed)
    .slice(0, limit)
    .map((tally) => tally.testId);
}

export type ConfirmationVerdict = "flaky" | "unstable_environment";

/** An InfrastructureFailureError for a failed state reset, so the hunt loop's backoff/halt applies. */
function resetFailure(ctx: HunterContext, detail: string): InfrastructureFailureError {
  const result: TestRunResult = {
    exitCode: -1,
    timedOut: false,
    cases: [],
    output: detail,
    stdout: "",
    stderr: detail,
    durationMs: 0,
    command: "role-state-reset",
  };
  return logInfrastructureFailure(ctx, result, infrastructureFailureKind(result) ?? "runner");
}

interface RerunCounts {
  readonly passed: number;
  readonly failed: number;
  readonly notRun: number;
}

/** One isolated confirmation rerun; an infrastructure failure throws, a failure is added to the tally as evidence. */
async function rerunForConfirmation(ctx: HunterContext, testIdValue: string, counts: RerunCounts): Promise<RerunCounts> {
  const runOptions: RunTestsOptions = {
    cwd: ctx.cwd,
    filter: filterForTestId(testIdValue),
    ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
    ...(ctx.childEnv ? { env: ctx.childEnv } : {}),
  };
  logRoundStarted(ctx, runOptions, "confirmation", testIdValue);
  const result = await ctx.runner.run(runOptions);
  const infraKind = infrastructureFailureKind(result);
  if (infraKind) throw logInfrastructureFailure(ctx, result, infraKind);
  const matching = result.cases.find((testCase) => buildTestId(testCase) === testIdValue);
  const status = matching ? normalizeStatus(matching.status) : null;
  if (status === "passed") return { ...counts, passed: counts.passed + 1 };
  if (status === null) return { ...counts, notRun: counts.notRun + 1 };
  ctx.tallies.record(testIdValue, "failed", matching?.message); // more evidence for the hypothesis
  return { ...counts, failed: counts.failed + 1 };
}

/**
 * The confirmation step for one suspected-flaky test: reset the role's state (its own Redis DB and
 * database, via ctx.resetState), then rerun the test in isolation `confirmationRuns` times. If the
 * failure did not reproduce, keep rerunning up to `adaptiveConfirmationRuns` in total, stopping at
 * the first failure: a rare flake needs more than 10 tries to show. Flaky only if it both passes and
 * fails after the reset; otherwise the earlier failures came from state left behind by other tests
 * or rounds, and it is marked unstable_environment (report only). Logs one flake_classified event
 * with the before/after-reset pass/fail counts either way.
 */
export async function confirmSuspectedFlaky(ctx: HunterContext, testIdValue: string): Promise<ConfirmationVerdict | null> {
  const before = ctx.tallies.get(testIdValue);
  const task = ctx.queue.getByTestId(testIdValue);
  if (!before || (task && task.state !== "candidate")) return null;

  let reset: "done" | "unavailable" = "unavailable";
  if (ctx.resetState) {
    const outcome = await ctx.resetState();
    if (!outcome.ok) throw resetFailure(ctx, `state reset failed before confirming ${testIdValue}: ${outcome.detail}`);
    reset = "done";
    ctx.events.write({ agent: "hunter", task: testIdValue, type: "state_reset", detail: outcome.detail });
  }

  const runs = ctx.confirmationRuns ?? DEFAULT_CONFIRMATION_RUNS;
  const budget = ctx.adaptiveConfirmationRuns ?? DEFAULT_ADAPTIVE_CONFIRMATION_RUNS;
  let counts: RerunCounts = { passed: 0, failed: 0, notRun: 0 };
  for (let i = 0; i < runs; i += 1) counts = await rerunForConfirmation(ctx, testIdValue, counts);

  let adaptive = "";
  if (counts.failed === 0 && counts.passed > 0 && budget > runs) {
    ctx.events.write({
      agent: "hunter",
      task: testIdValue,
      type: "adaptive_reruns_started",
      detail: `not reproduced in ${runs} reruns (passed=${counts.passed} failed=0 notRun=${counts.notRun}); beforeReset passed=${before.passed} failed=${before.failed}; budget=${budget} reruns in total`,
    });
    let used = runs;
    for (; used < budget && counts.failed === 0; used += 1) counts = await rerunForConfirmation(ctx, testIdValue, counts);
    adaptive = ` adaptiveReruns=${used}/${budget}`;
  }

  const { passed, failed, notRun } = counts;
  const verdict: ConfirmationVerdict = passed > 0 && failed > 0 ? "flaky" : "unstable_environment";
  const evidence = `afterReset passed=${passed} failed=${failed} notRun=${notRun} beforeReset passed=${before.passed} failed=${before.failed} reset=${reset}${adaptive}`;
  ctx.events.write({ agent: "hunter", task: testIdValue, type: "flake_classified", detail: `verdict=${verdict} ${evidence}` });

  if (verdict === "flaky") {
    // The rate is computed here, from the after-reset counts only: never from a model's text.
    const measurement = { passed, failed };
    ctx.queue.confirmFlaky(testIdValue, {
      flakeRate: measuredFlakeRate(measurement),
      category: "unknown",
      notes: `${measuredNotesLine(measurement, evidence)}\nawaiting hypothesis`,
    });
  } else {
    ctx.queue.markUnstableEnvironment(testIdValue, `not flaky after a state reset; ${evidence}`);
    ctx.tallies.delete(testIdValue);
    ctx.events.write({ agent: "hunter", task: testIdValue, type: "marked_unstable_environment", detail: evidence });
  }
  return verdict;
}

/** Builds a `filter` argument for one test id ("Class::name"), escaping regex metacharacters in the name. */
export function filterForTestId(testIdValue: string): string {
  const separatorIndex = testIdValue.lastIndexOf("::");
  const name = separatorIndex === -1 ? testIdValue : testIdValue.slice(separatorIndex + 2);
  return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
