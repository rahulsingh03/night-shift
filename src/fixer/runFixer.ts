import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CheatPatterns, TestRunner } from "../adapters/types.js";
import type { EventLog } from "../events/EventLog.js";
import type { QueueStore } from "../queue/QueueStore.js";
import type { TaskRecord } from "../queue/types.js";
import type { InfrastructureFailureKind } from "../testrunner/infrastructureFailure.js";
import { Verifier } from "../verifier/Verifier.js";
import { abandonFixAttempt, commitAll, createFixBranch } from "../workspace/gitOps.js";
import { classToFilePath, DEFAULT_PSR4_MAPPINGS, type Psr4Mapping } from "./classFilePath.js";
import type { FixerAgent } from "./FixerAgent.js";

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
  /** The Fixer role's complete test-runner child env (workspace/roleEnv.ts); contains secrets, never logged. */
  readonly childEnv?: Readonly<Record<string, string>>;
}

export type FixOutcome = "fixed" | "needs_human" | "retrying" | "no_task" | "no_source_file" | "infrastructure_failure";

export interface FixAttemptResult {
  readonly outcome: FixOutcome;
  readonly testId?: string;
  readonly detail?: string;
  /** Set when outcome is "infrastructure_failure": the worker counts "connectivity" toward its halt. */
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

  ctx.events.write({ agent: "fixer", task: task.testId, type: "claimed", detail: `attempt ${task.attempts}/${MAX_FIX_ATTEMPTS}` });

  const separatorIndex = task.testId.lastIndexOf("::");
  const classname = separatorIndex === -1 ? task.testId : task.testId.slice(0, separatorIndex);
  const relativePath = classToFilePath(classname, ctx.psr4Mappings ?? DEFAULT_PSR4_MAPPINGS);
  if (!relativePath) {
    return finishAttempt(ctx, task, "no_source_file", `no PSR-4 mapping for ${classname}`);
  }

  const branch = createFixBranch(ctx.worktreePath, task.testId);
  ctx.events.write({ agent: "fixer", task: task.testId, type: "branch_created", detail: branch });

  const absolutePath = join(ctx.appPath, relativePath);
  let beforeSource: string;
  try {
    beforeSource = readFileSync(absolutePath, "utf8");
  } catch {
    abandonFixAttempt(ctx.worktreePath, ctx.baseCommit, branch);
    return finishAttempt(ctx, task, "no_source_file", `"${relativePath}" does not exist in the worktree.`);
  }

  await ctx.agent.attemptFix({
    testId: task.testId,
    category: task.category ?? "unknown",
    notes: task.notes ?? "",
    flakeRate: task.flakeRate ?? 0,
  });

  const afterSource = readFileSync(absolutePath, "utf8");
  const verifier = new Verifier({
    runner: ctx.runner,
    cwd: ctx.appPath,
    ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
    ...(ctx.cheatPatterns ? { cheatPatterns: ctx.cheatPatterns } : {}),
    ...(ctx.verifierOptions?.isolatedRuns !== undefined ? { isolatedRuns: ctx.verifierOptions.isolatedRuns } : {}),
    ...(ctx.verifierOptions?.fullSuiteRuns !== undefined ? { fullSuiteRuns: ctx.verifierOptions.fullSuiteRuns } : {}),
    ...(ctx.childEnv ? { env: ctx.childEnv } : {}),
  });
  const verdict = await verifier.verify(task.testId, beforeSource, afterSource);

  ctx.events.write({
    agent: "fixer",
    task: task.testId,
    type: "verified",
    detail: `ok=${verdict.ok} reason=${verdict.reason ?? "none"} isolated=${verdict.isolatedPasses}/${verdict.isolatedRuns} fullSuite=${verdict.fullSuitePasses}/${verdict.fullSuiteRuns}`,
  });

  if (verdict.ok) {
    commitAll(ctx.worktreePath, `Night Shift: fix flaky test ${task.testId}`);
    return finishAttempt(ctx, task, "fixed");
  }

  abandonFixAttempt(ctx.worktreePath, ctx.baseCommit, branch);
  if (verdict.reason === "infrastructure_failure") {
    // Not evidence about the fix: the tests never really ran. Back to the queue (never needs_human
    // from this path); the worker counts consecutive connectivity failures and halts the role.
    const infraDetail = verdict.detail ?? "infrastructure failure";
    ctx.queue.returnToQueue(task.id, ctx.workerId, `infrastructure failure during verification: ${infraDetail}`);
    ctx.events.write({ agent: "fixer", task: task.testId, type: "infrastructure_failure", detail: infraDetail });
    return {
      outcome: "infrastructure_failure",
      testId: task.testId,
      detail: infraDetail,
      ...(verdict.infrastructureKind ? { infrastructureKind: verdict.infrastructureKind } : {}),
    };
  }
  const detail = verdict.reason ? `${verdict.reason}: ${verdict.detail ?? "no further detail"}` : verdict.detail;
  return finishAttempt(ctx, task, "verification_failed", detail);
}

/** Failure outcomes that still have attempts remaining go back to confirmed_flaky; exhausted ones go to needs_human. */
type FailureKind = "no_source_file" | "verification_failed";

function finishAttempt(
  ctx: FixerContext,
  task: TaskRecord,
  outcome: "fixed" | FailureKind,
  detail?: string
): FixAttemptResult {
  if (outcome === "fixed") {
    ctx.queue.markFixed(task.id, ctx.workerId);
    ctx.events.write({ agent: "fixer", task: task.testId, type: "fixed", detail: detail ?? "" });
    return { outcome: "fixed", testId: task.testId, ...(detail ? { detail } : {}) };
  }

  const exhausted = task.attempts >= MAX_FIX_ATTEMPTS;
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
  ctx.events.write({ agent: "fixer", task: task.testId, type: reportedOutcome, detail: detail ?? outcome });
  return { outcome: reportedOutcome, testId: task.testId, ...(detail ? { detail } : {}) };
}
