import { errorTextIn, firstLines } from "../events/errorText.js";
import type { TaskRecord } from "../queue/types.js";
import type { InfrastructureFailureKind } from "../testrunner/infrastructureFailure.js";
import { loadCachedBaseline } from "../verifier/baseline.js";
import { ignoredFlakyField, targetField } from "../verifier/ignoredFlaky.js";
import { fullSuiteIgnoreSet } from "../verifier/ignoreSet.js";
import { Verifier, type VerifierResult } from "../verifier/Verifier.js";
import { branchExists, fixBranchName, forceCheckoutDetached, resetWorktree } from "../workspace/gitOps.js";
import { attemptOneFix, checkIntegrity, type FixerContext, type FixOutcome } from "./runFixer.js";

export const REGRESSION_CHECK_INTERVAL_MS = 30 * 60_000;
export const REGRESSION_ISOLATED_RUNS = 20;
export const REGRESSION_FULL_SUITE_RUNS = 3;

export interface FixerStepResult {
  readonly outcome: FixOutcome | "fix_holds" | "regressed" | "check_skipped" | "check_error";
  readonly testId?: string;
  readonly detail?: string;
  readonly infrastructureKind?: InfrastructureFailureKind;
}

/** One turn of the Fixer: fixing always comes first; only with nothing to fix is one old fix re-checked. */
export async function runFixerStep(ctx: FixerContext): Promise<FixerStepResult> {
  const attempt = await attemptOneFix(ctx);
  return attempt.outcome === "no_task" ? recheckOneFix(ctx) : attempt;
}

/**
 * Re-verifies the one fixed task most overdue for it, on its own fix branch. Does nothing while any
 * task is being fixed or waiting to be. It checks one task per call, so the caller looks for new
 * fixing work between checks. A git error is logged and retried next interval, never thrown.
 */
export async function recheckOneFix(ctx: FixerContext): Promise<FixerStepResult> {
  if (ctx.queue.listByState("fixing").length > 0 || ctx.queue.listByState("confirmed_flaky").length > 0) return { outcome: "no_task" };
  const task = ctx.queue.nextFixedDueForCheck(ctx.regressionWatch?.intervalMs ?? REGRESSION_CHECK_INTERVAL_MS);
  if (!task) return { outcome: "no_task" };

  const branch = fixBranchName(task.testId);
  try {
    if (!branchExists(ctx.worktreePath, branch)) {
      const detail = `fix branch ${branch} no longer exists`;
      ctx.queue.recordFixedCheck(task.id);
      ctx.events.write({ agent: "fixer", task: task.testId, type: "regression_check_skipped", detail });
      return { outcome: "check_skipped", testId: task.testId, detail };
    }
    ctx.events.write({ agent: "fixer", task: task.testId, type: "regression_check_started", detail: branch });
    moveWorktreeTo(ctx, task, branch);
    return conclude(ctx, task, await verifyFix(ctx, task));
  } catch (error) {
    return checkError(ctx, task, error);
  } finally {
    // Back to the pinned commit, so the next fix never starts from the branch that was checked.
    try {
      moveWorktreeTo(ctx, task, ctx.baseCommit);
    } catch (error) {
      checkError(ctx, task, error);
    }
  }
}

function moveWorktreeTo(ctx: FixerContext, task: TaskRecord, ref: string): void {
  resetWorktree(ctx.worktreePath, ctx.preservedPaths ?? []);
  forceCheckoutDetached(ctx.worktreePath, ref);
  checkIntegrity(ctx, task.testId, "regression check");
}

function checkError(ctx: FixerContext, task: TaskRecord, error: unknown): FixerStepResult {
  const detail = error instanceof Error ? error.message : String(error);
  ctx.queue.recordFixedCheck(task.id);
  ctx.events.write({ agent: "fixer", task: task.testId, type: "regression_check_error", detail });
  return { outcome: "check_error", testId: task.testId, detail };
}

function verifyFix(ctx: FixerContext, task: TaskRecord): Promise<VerifierResult> {
  // This branch holds only its own fix: any other test already known to be flaky or broken can fail
  // here without saying anything about it.
  const baseline = ctx.baseline ? loadCachedBaseline(ctx.baseline.cachePath, ctx.baseCommit) : null;
  return new Verifier({
    runner: ctx.runner,
    cwd: ctx.appPath,
    isolatedRuns: ctx.regressionWatch?.isolatedRuns ?? REGRESSION_ISOLATED_RUNS,
    fullSuiteRuns: ctx.regressionWatch?.fullSuiteRuns ?? REGRESSION_FULL_SUITE_RUNS,
    fullSuiteSeedBase: Date.now(), // orders the earlier checks have not tried
    knownBroken: baseline?.knownBroken ?? [],
    ignoredFlaky: () => fullSuiteIgnoreSet(ctx.queue, ctx.failureHistory),
    ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
    ...(ctx.childEnv ? { env: ctx.childEnv } : {}),
  }).verifyRuns(task.testId);
}

function conclude(ctx: FixerContext, task: TaskRecord, verdict: VerifierResult): FixerStepResult {
  const { testId } = task;
  if (verdict.reason === "infrastructure_failure") {
    // Says nothing about the fix: it stays fixed, and is checked again at the next interval.
    ctx.queue.recordFixedCheck(task.id);
    const detail = `during regression check: ${verdict.detail ?? "no detail"}`;
    ctx.events.write({ agent: "fixer", task: testId, type: "infrastructure_failure", detail });
    return { outcome: "infrastructure_failure", testId, detail, ...(verdict.infrastructureKind ? { infrastructureKind: verdict.infrastructureKind } : {}) };
  }

  const counts = `isolated=${verdict.isolatedPasses}/${verdict.isolatedRuns} fullSuite=${verdict.fullSuitePasses}/${verdict.fullSuiteRuns} ${targetField(verdict)}`;
  ctx.events.write({
    agent: "fixer",
    task: testId,
    type: "regression_check_finished",
    detail: `holds=${verdict.ok} ${counts} ${ignoredFlakyField(verdict.ignoredFlaky ?? [])} excluded=[${(verdict.knownBrokenExcluded ?? []).join(", ")}]`,
  });
  if (verdict.ok) {
    ctx.queue.recordFixedCheck(task.id);
    return { outcome: "fix_holds", testId };
  }

  const detail = `fix on ${fixBranchName(testId)} no longer holds: ${counts} ${verdict.reason ?? ""}: ${verdict.detail ?? "no detail"}`;
  ctx.queue.markRegressed(testId, detail);
  const detected = ctx.events.write({ agent: "fixer", task: testId, type: "regression_detected", detail: firstLines(detail) });
  // reconcile expects a needs_human event for every needs_human task
  ctx.events.write({ agent: "fixer", task: testId, type: "needs_human", detail: `fix no longer holds; ${errorTextIn(detected)}` });
  return { outcome: "regressed", testId, detail };
}
