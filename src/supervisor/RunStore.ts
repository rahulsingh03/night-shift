import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type RunStatus = "running" | "stopped";

export interface RunRecord {
  readonly runId: string;
  readonly startedAt: string;
  /** Fixed at creation from runHours; a --resume continues toward this same deadline, never extends it. */
  readonly deadlineAt: string;
  readonly maxUsd: number;
  readonly baseCommit: string;
  readonly targetRepoPath: string;
  readonly fakeModel: boolean;
  readonly status: RunStatus;
  readonly stopReason?: string;
}

function runFilePath(runsRoot: string, runId: string): string {
  return join(runsRoot, runId, "run.json");
}

/** A short, sortable, filesystem- and branch-name-safe run id, e.g. "run-20261220-184512". */
export function generateRunId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "").replace("T", "-");
  return `run-${stamp}`;
}

export interface CreateRunInput {
  readonly runId: string;
  readonly runHours: number;
  readonly maxUsd: number;
  readonly baseCommit: string;
  readonly targetRepoPath: string;
  readonly fakeModel: boolean;
  readonly now?: Date;
}

/** Creates and persists a new run's record. Throws if a run.json already exists at that id. */
export function createRun(runsRoot: string, input: CreateRunInput): RunRecord {
  const path = runFilePath(runsRoot, input.runId);
  if (existsSync(path)) {
    throw new Error(`A run record already exists at ${path}; use --resume ${input.runId} instead.`);
  }
  const now = input.now ?? new Date();
  const record: RunRecord = {
    runId: input.runId,
    startedAt: now.toISOString(),
    deadlineAt: new Date(now.getTime() + input.runHours * 60 * 60 * 1000).toISOString(),
    maxUsd: input.maxUsd,
    baseCommit: input.baseCommit,
    targetRepoPath: input.targetRepoPath,
    fakeModel: input.fakeModel,
    status: "running",
  };
  mkdirSync(join(runsRoot, input.runId), { recursive: true });
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return record;
}

export function loadRun(runsRoot: string, runId: string): RunRecord {
  const path = runFilePath(runsRoot, runId);
  if (!existsSync(path)) {
    throw new Error(`No run record found at ${path}; cannot resume an unknown run id.`);
  }
  return JSON.parse(readFileSync(path, "utf8")) as RunRecord;
}

export function runExists(runsRoot: string, runId: string): boolean {
  return existsSync(runFilePath(runsRoot, runId));
}

/** Marks a run stopped (deadline reached, budget exhausted, or an explicit stop) with a short reason. */
export function markRunStopped(runsRoot: string, runId: string, stopReason: string): RunRecord {
  const record = loadRun(runsRoot, runId);
  const updated: RunRecord = { ...record, status: "stopped", stopReason };
  writeFileSync(runFilePath(runsRoot, runId), `${JSON.stringify(updated, null, 2)}\n`, "utf8");
  return updated;
}

/** True once `now` has passed the run's fixed deadline. */
export function isPastDeadline(record: Pick<RunRecord, "deadlineAt">, now: Date = new Date()): boolean {
  return now.getTime() >= Date.parse(record.deadlineAt);
}
