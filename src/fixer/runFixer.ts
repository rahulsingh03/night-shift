import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CheatPatterns, TestRunner } from "../adapters/types.js";
import { errorTextIn, firstLines } from "../events/errorText.js";
import type { EventLog } from "../events/EventLog.js";
import type { QueueStore } from "../queue/QueueStore.js";
import type { TaskRecord } from "../queue/types.js";
import type { InfrastructureFailureKind } from "../testrunner/infrastructureFailure.js";
import { Verifier } from "../verifier/Verifier.js";
import { ignoredFlakyField, targetField } from "../verifier/ignoredFlaky.js";
import { fullSuiteIgnoreSet } from "../verifier/ignoreSet.js";
import { infrastructureEvidence, isEnvironmentFailure } from "../testrunner/infrastructureFailure.js";
import { ensureSuiteBaseline, loadCachedBaseline } from "../verifier/baseline.js";
import {
  abandonFixAttempt,
  commitAll,
  createFixBranch,
  forceCheckoutDetached,
  isCleanAtCommit,
  resetWorktree,
} from "../workspace/gitOps.js";
import { ORDER_CHECK_SEEDS } from "../hunter/classify.js";
import { classToFilePath, DEFAULT_PSR4_MAPPINGS, type Psr4Mapping } from "./classFilePath.js";
import { ModelKeyRejectedError } from "../supervisor/workerHalt.js";
import { noFinalResponse } from "../supervisor/modelOutput.js";
import type { FixerAgent } from "./FixerAgent.js";
import type { InfrastructureGate } from "./infrastructureGate.js";

export const MAX_FIX_ATTEMPTS = 3;

export interface FixerContext {
  /** The Fixer worktree root (the git worktree itself; branches are created here). */
  readonly worktreePath: string;
  /** The Fixer worktree's appPath: the target project's own root (composer.json/tests/etc.) lives here. */
  readonly appPath: string;
  readonly appSubdir: string;
  readonly baseCommit: string;
  readonly queue: QueueStore;
  /** The target project's TestFrameworkAdapter (Fixer and the Verifier it drives only need run()). */
  readonly runner: TestRunner;
  readonly agent: FixerAgent;
  readonly events: EventLog;
  readonly workerId: string;
  readonly leaseMs: number;
  readonly timeoutMs?: number;
  readonly psr4Mappings?: readonly Psr4Mapping[];
  /** The adapter's own cheat-detection syntax for the Verifier's diff guard; defaults to Pest's. */
  readonly cheatPatterns?: CheatPatterns;
  readonly verifierOptions?: { readonly isolatedRuns?: number; readonly fullSuiteRuns?: number };
  /** Tests with a recorded failure in this run's Hunter tallies (read again at every verification run). */
  readonly failureHistory?: () => readonly string[];
  /** The Fixer role's complete test-runner child env (workspace/roleEnv.ts); contains secrets, never logged. */
  readonly childEnv?: Readonly<Record<string, string>>;
  /**
   * Post-reset integrity check (workspace/isolation.ts ensureWorktreeIntegrity bound to this
   * worktree): returns the generated files it had to recreate. Run after every reset and before
   * every verification. `refreshConfig` (start of an attempt, at the pinned commit) also rebuilds an
   * outdated phpunit.nightshift.xml.
   */
  readonly ensureWorkspaceIntegrity?: (options?: { readonly refreshConfig?: boolean }) => readonly string[];
  /** Repo-relative TARGET_CLONE_PATHS: kept by every per-attempt reset (never git-cleaned). */
  readonly preservedPaths?: readonly string[];
  /**
   * Baseline-aware full-suite verification: before the first edit, the full suite runs `runs` times
   * (default 3) on the pinned commit and tests failing in all of them become known_broken, cached at
   * `cachePath` for the rest of the run. Omit to keep the strict rule (every full-suite run exits 0).
   */
  readonly baseline?: { readonly cachePath: string; readonly runs?: number; readonly seedBase?: number };
  /** Overrides for the regression watch (fixer/regressionWatch.ts): 30 minutes, 20 isolated and 3 full-suite runs. */
  readonly regressionWatch?: { readonly intervalMs?: number; readonly isolatedRuns?: number; readonly fullSuiteRuns?: number };
  /** Asks the services themselves whether a failure is an outage; omitted: every environment-level failure is one. */
  readonly infrastructure?: InfrastructureGate;
}

type BaselineResolution =
  | { readonly kind: "ok"; readonly knownBroken: readonly string[] | undefined }
  | { readonly kind: "infra"; readonly detail: string; readonly infraKind: InfrastructureFailureKind };

/**
 * The run's known_broken list: the cache when present, else computed now -- but only while the
 * worktree is clean at the pinned commit, i.e. before the Fixer has edited anything. Otherwise
 * (e.g. a resumed run sitting on a fix branch) the attempt falls back to the strict rule.
 */
async function resolveBaseline(ctx: FixerContext, task: TaskRecord): Promise<BaselineResolution> {
  if (!ctx.baseline) return { kind: "ok", knownBroken: undefined };
  const cached = loadCachedBaseline(ctx.baseline.cachePath, ctx.baseCommit);
  if (cached) return { kind: "ok", knownBroken: cached.knownBroken };
  if (!isCleanAtCommit(ctx.worktreePath, ctx.baseCommit)) {
    ctx.events.write({
      agent: "fixer",
      task: task.testId,
      type: "baseline_skipped",
      detail: `worktree is not clean at pinned commit ${ctx.baseCommit}; strict full-suite rule for this attempt`,
    });
    return { kind: "ok", knownBroken: undefined };
  }
  const outcome = await ensureSuiteBaseline({
    runner: ctx.runner,
    cwd: ctx.appPath,
    baseCommit: ctx.baseCommit,
    cachePath: ctx.baseline.cachePath,
    ...(ctx.baseline.runs !== undefined ? { runs: ctx.baseline.runs } : {}),
    ...(ctx.baseline.seedBase !== undefined ? { seedBase: ctx.baseline.seedBase } : {}),
    ...(ctx.childEnv ? { env: ctx.childEnv } : {}),
    ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
  });
  if (!outcome.ok) {
    const detail = `${outcome.kind} failure during baseline: mode=full_suite exit=${outcome.result.exitCode} cases=${outcome.result.cases.length} ${infrastructureEvidence(outcome.result, ctx.childEnv)}`;
    return { kind: "infra", detail, infraKind: outcome.kind };
  }
  const { baseline } = outcome;
  ctx.events.write({
    agent: "fixer",
    task: null,
    type: "baseline_computed",
    detail: `commit=${baseline.baseCommit} seeds=${baseline.seeds.join(",")} knownBroken=${baseline.knownBroken.length}: ${baseline.knownBroken.join(", ")}`,
  });
  return { kind: "ok", knownBroken: baseline.knownBroken };
}

/**
 * An attempt that never got to test the fix. In an outage the task goes back untouched, attempt
 * included, and the caller waits. A failure tied to the task (a timeout, say) uses an attempt like
 * any other, so a task that keeps hitting one leaves the queue instead of blocking the Fixer.
 */
async function finishInfrastructureFailure(
  ctx: FixerContext,
  task: TaskRecord,
  detail: string,
  kind: InfrastructureFailureKind = "runner",
  eventDetail: string = `attempt=${task.attempts}/${MAX_FIX_ATTEMPTS} reason=infrastructure_failure ${detail}`
): Promise<FixAttemptResult> {
  const { outage, reason } = ctx.infrastructure
    ? await ctx.infrastructure.judge(task.id, kind)
    : { outage: isEnvironmentFailure(kind), reason: kind };
  if (outage) {
    ctx.queue.returnToQueueKeepingAttempt(task.id, ctx.workerId);
    const outageDetail = `attempt not used, task back in the queue (${reason}); ${eventDetail}`;
    ctx.events.write({ agent: "fixer", task: task.testId, type: "infrastructure_failure", detail: outageDetail });
    return { outcome: "waiting_for_infrastructure", testId: task.testId, detail: reason, infrastructureKind: kind };
  }
  const notes = `infrastructure_failure: ${detail}`;
  const outcome = task.attempts >= MAX_FIX_ATTEMPTS ? "needs_human" : "infrastructure_failure";
  if (outcome === "needs_human") ctx.queue.markNeedsHuman(task.id, ctx.workerId, notes);
  else ctx.queue.returnToQueue(task.id, ctx.workerId, notes);
  ctx.events.write({ agent: "fixer", task: task.testId, type: outcome, detail: eventDetail });
  return { outcome, testId: task.testId, detail, infrastructureKind: kind };
}

/**
 * Every attempt starts from the pinned commit, wherever the worktree was left: on an earlier run's
 * commit, or on the previous fix's branch (whose commits stay on that branch).
 */
function startFromPinnedCommit(ctx: FixerContext, task: TaskRecord): void {
  if (!isCleanAtCommit(ctx.worktreePath, ctx.baseCommit)) {
    resetWorktree(ctx.worktreePath, ctx.preservedPaths ?? []);
    forceCheckoutDetached(ctx.worktreePath, ctx.baseCommit);
    ctx.events.write({ agent: "fixer", task: task.testId, type: "worktree_moved_to_base", detail: ctx.baseCommit });
  }
  checkIntegrity(ctx, task.testId, "before attempt", true);
}

export function checkIntegrity(ctx: FixerContext, task: string, when: string, refreshConfig = false): void {
  const repaired = ctx.ensureWorkspaceIntegrity?.({ refreshConfig }) ?? [];
  if (repaired.length > 0) {
    ctx.events.write({ agent: "fixer", task, type: "workspace_integrity_repaired", detail: `${when}: regenerated ${repaired.join(", ")}` });
  }
}

/** Resets a failed attempt (abandonFixAttempt) and immediately re-checks the generated files survived. */
function abandonAndCheck(ctx: FixerContext, task: TaskRecord, branch: string): void {
  abandonFixAttempt(ctx.worktreePath, ctx.baseCommit, branch, ctx.preservedPaths ?? []);
  checkIntegrity(ctx, task.testId, "after reset");
}

export type FixOutcome =
  | "fixed"
  | "needs_human"
  | "retrying"
  | "no_task"
  | "no_source_file"
  | "infrastructure_failure"
  /** An outage: the task kept its attempt, and nothing should be claimed until the services are back. */
  | "waiting_for_infrastructure";

export interface FixAttemptResult {
  readonly outcome: FixOutcome;
  readonly testId?: string;
  readonly detail?: string;
  /** Set when the tests never really ran, whether the task was requeued or is now needs_human: the worker backs off. */
  readonly infrastructureKind?: InfrastructureFailureKind;
}

/**
 * One full attempt: claim a confirmed_flaky task, create its branch, find the test's source file
 * by PSR-4, run the Fixer agent, then the Verifier (plain code — never the agent's own say-so).
 * Pass -> commit on the branch, mark fixed. Fail -> abandon the attempt's edits; attempts < max ->
 * back to confirmed_flaky, claimable again; attempts exhausted -> needs_human with the Verifier's
 * reason recorded in notes. Returns "no_task" when nothing is claimable right now (the normal idle
 * case, not an error) and "no_source_file" when PSR-4 cannot locate the test's class at all.
 */
export async function attemptOneFix(ctx: FixerContext): Promise<FixAttemptResult> {
  const task = ctx.queue.claimForFixing(ctx.workerId, ctx.leaseMs);
  if (!task) return { outcome: "no_task" };

  // Hard cap: a task already past the limit (e.g. counted up by an older build that charged
  // infrastructure failures as attempts) goes straight to needs_human, never a 4th attempt.
  if (task.attempts > MAX_FIX_ATTEMPTS) {
    const notes = `attempt cap reached: ${task.attempts - 1} attempts already used (max ${MAX_FIX_ATTEMPTS})`;
    ctx.queue.markNeedsHuman(task.id, ctx.workerId, notes);
    ctx.events.write({ agent: "fixer", task: task.testId, type: "needs_human", detail: notes });
    return { outcome: "needs_human", testId: task.testId, detail: notes };
  }

  ctx.events.write({ agent: "fixer", task: task.testId, type: "claimed", detail: `attempt ${task.attempts}/${MAX_FIX_ATTEMPTS}` });
  startFromPinnedCommit(ctx, task);

  const separatorIndex = task.testId.lastIndexOf("::");
  const classname = separatorIndex === -1 ? task.testId : task.testId.slice(0, separatorIndex);
  const relativePath = classToFilePath(classname, ctx.psr4Mappings ?? DEFAULT_PSR4_MAPPINGS);
  if (!relativePath) {
    return finishAttempt(ctx, task, "no_source_file", `no PSR-4 mapping for ${classname}`);
  }

  // Before any edit: the full suite's own known_broken tests on the pinned commit.
  const baseline = await resolveBaseline(ctx, task);
  if (baseline.kind === "infra") return finishInfrastructureFailure(ctx, task, baseline.detail, baseline.infraKind);

  const branch = createFixBranch(ctx.worktreePath, task.testId);
  ctx.events.write({ agent: "fixer", task: task.testId, type: "branch_created", detail: branch });

  const absolutePath = join(ctx.appPath, relativePath);
  let beforeSource: string;
  try {
    beforeSource = readFileSync(absolutePath, "utf8");
  } catch {
    abandonAndCheck(ctx, task, branch);
    return finishAttempt(ctx, task, "no_source_file", `"${relativePath}" does not exist in the worktree.`);
  }

  try {
    await ctx.agent.attemptFix({
      testId: task.testId,
      category: task.category ?? "unknown",
      notes: task.notes ?? "",
      flakeRate: task.flakeRate ?? 0,
      ...(previousAttemptTruncated(task.notes) ? { concise: true } : {}),
    });
  } catch (error) {
    if (error instanceof ModelKeyRejectedError) {
      // Not the task's fault: it goes back with its attempt, ready for a --resume with a working key.
      abandonAndCheck(ctx, task, branch);
      ctx.queue.returnToQueueKeepingAttempt(task.id, ctx.workerId);
      throw error;
    }
    const noFinal = noFinalResponse(error);
    if (!noFinal) throw error;
    // The model, not the worker, failed: an ordinary failed attempt. The lease is released and the loop goes on.
    abandonAndCheck(ctx, task, branch);
    const attempt = `attempt=${task.attempts}/${MAX_FIX_ATTEMPTS}`;
    const message = firstLines(error instanceof Error ? error.message : String(error));
    ctx.events.write({ agent: "fixer", task: task.testId, type: MODEL_NO_FINAL_RESPONSE, detail: `${attempt} ${noFinal.detail} ${message}` });
    const notes = [...withoutModelFailureLines(task.notes), `${MODEL_NO_FINAL_RESPONSE}: ${noFinal.detail}`].join("\n");
    return finishAttempt(ctx, task, MODEL_NO_FINAL_RESPONSE, notes, `${attempt} reason=${MODEL_NO_FINAL_RESPONSE} ${noFinal.detail}`);
  }

  const afterSource = readFileSync(absolutePath, "utf8");
  checkIntegrity(ctx, task.testId, "before verification");
  const verifier = new Verifier({
    runner: ctx.runner,
    cwd: ctx.appPath,
    ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
    ...(ctx.cheatPatterns ? { cheatPatterns: ctx.cheatPatterns } : {}),
    ...(ctx.verifierOptions?.isolatedRuns !== undefined ? { isolatedRuns: ctx.verifierOptions.isolatedRuns } : {}),
    ...(ctx.verifierOptions?.fullSuiteRuns !== undefined ? { fullSuiteRuns: ctx.verifierOptions.fullSuiteRuns } : {}),
    ...(ctx.childEnv ? { env: ctx.childEnv } : {}),
    ...(baseline.knownBroken ? { knownBroken: baseline.knownBroken } : {}),
    ignoredFlaky: () => fullSuiteIgnoreSet(ctx.queue, ctx.failureHistory),
    // The test orders that exposed an order-dependent test must be among those its fix is checked on.
    ...(task.category === "order_dependent" ? { fullSuiteSeedBase: ORDER_CHECK_SEEDS[0] } : {}),
  });
  const verdict = await verifier.verify(task.testId, beforeSource, afterSource);

  const baselineReport = baseline.knownBroken
    ? ` knownBroken=${baseline.knownBroken.length} excluded=[${(verdict.knownBrokenExcluded ?? []).join(", ")}]`
    : " knownBroken=none(strict)";
  const counts = `reason=${verdict.reason ?? "none"} isolated=${verdict.isolatedPasses}/${verdict.isolatedRuns} fullSuite=${verdict.fullSuitePasses}/${verdict.fullSuiteRuns} ${targetField(verdict)}`;
  const failureReport = verdict.ok ? "" : ` detail=${firstLines(verdict.detail ?? "none")}`;
  const verified = ctx.events.write({
    agent: "fixer",
    task: task.testId,
    type: "verified",
    detail: `ok=${verdict.ok} ${counts} ${ignoredFlakyField(verdict.ignoredFlaky ?? [])}${baselineReport}${failureReport}`,
  });

  if (verdict.ok) {
    commitAll(ctx.worktreePath, `Night Shift: fix flaky test ${task.testId}`);
    return finishAttempt(ctx, task, "fixed");
  }

  abandonAndCheck(ctx, task, branch);
  // The verified event has the error text; the task's notes keep it in full. No other event repeats it.
  const eventDetail = `attempt=${task.attempts}/${MAX_FIX_ATTEMPTS} ${counts}; ${errorTextIn(verified)}`;
  if (verdict.reason === "infrastructure_failure") {
    return finishInfrastructureFailure(ctx, task, verdict.detail ?? "infrastructure failure", verdict.infrastructureKind, eventDetail);
  }
  const detail = verdict.reason ? `${verdict.reason}: ${verdict.detail ?? "no further detail"}` : verdict.detail;
  return finishAttempt(ctx, task, verdict.reason === "test_not_found" ? "test_not_found" : "verification_failed", detail, eventDetail);
}

/** Failure outcomes that still have attempts remaining go back to confirmed_flaky; exhausted ones, and a test that
 *  cannot be found at all (another attempt would not find it either), go to needs_human. */
type FailureKind = "no_source_file" | "verification_failed" | "test_not_found" | typeof MODEL_NO_FINAL_RESPONSE;

const MODEL_NO_FINAL_RESPONSE = "model_no_final_response";

/** The task's notes without an earlier attempt's model_no_final_response line (the Hunter's hypothesis stays). */
function withoutModelFailureLines(notes: string | null): string[] {
  return (notes ?? "").split("\n").filter((line) => line.length > 0 && !line.startsWith(`${MODEL_NO_FINAL_RESPONSE}:`));
}

/** True when the last attempt ended at the model's output limit (see the notes line attemptOneFix writes). */
function previousAttemptTruncated(notes: string | null): boolean {
  return (notes ?? "").split("\n").some((line) => line.startsWith(`${MODEL_NO_FINAL_RESPONSE}: truncated=true`));
}

function finishAttempt(
  ctx: FixerContext,
  task: TaskRecord,
  outcome: "fixed" | FailureKind,
  detail?: string,
  /** For the event, when an earlier event already has the error text; default: the detail's first lines. */
  eventDetail: string = firstLines(detail ?? outcome)
): FixAttemptResult {
  if (outcome === "fixed") {
    ctx.queue.markFixed(task.id, ctx.workerId);
    ctx.events.write({ agent: "fixer", task: task.testId, type: "fixed", detail: detail ?? "" });
    return { outcome: "fixed", testId: task.testId, ...(detail ? { detail } : {}) };
  }

  const exhausted = outcome === "test_not_found" || task.attempts >= MAX_FIX_ATTEMPTS;
  let reportedOutcome: FixOutcome;
  if (exhausted) {
    reportedOutcome = "needs_human";
  } else if (outcome === "no_source_file") {
    reportedOutcome = "no_source_file";
  } else {
    reportedOutcome = "retrying";
  }
  if (exhausted) {
    ctx.queue.markNeedsHuman(task.id, ctx.workerId, detail ?? `exhausted ${MAX_FIX_ATTEMPTS} attempts (${outcome})`);
  } else {
    ctx.queue.returnToQueue(task.id, ctx.workerId, detail ?? outcome);
  }
  ctx.events.write({ agent: "fixer", task: task.testId, type: reportedOutcome, detail: eventDetail });
  return { outcome: reportedOutcome, testId: task.testId, ...(detail ? { detail } : {}) };
}
