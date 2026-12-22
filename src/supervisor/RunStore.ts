import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RecordedSettings, RunSettings } from "../config/runSettings.js";

export type RunStatus = "running" | "stopped";

export interface RunRecord {
  readonly runId: string;
  readonly startedAt: string;
  /** The run's allowance of ACTIVE hours, fixed at creation. Absent only in records from older versions. */
  readonly runHours?: number;
  /** Seconds the run has actually been running, over every session; time spent stopped is never added. */
  readonly activeSeconds?: number;
  /** Up to when activeSeconds is counted; the next charge while running starts here. */
  readonly activeCheckpointAt?: string;
  /** When the current session runs out of active time; recomputed by every --resume (see resumeRun). */
  readonly deadlineAt: string;
  readonly maxUsd: number;
  readonly baseCommit: string;
  readonly targetRepoPath: string;
  readonly fakeModel: boolean;
  /** provider:model, never a key; null when none was configured. Absent only in records from older versions. */
  readonly model?: string | null;
  readonly status: RunStatus;
  readonly stopReason?: string;
}

const MS_PER_HOUR = 60 * 60 * 1000;

function runFilePath(runsRoot: string, runId: string): string {
  return join(runsRoot, runId, "run.json");
}

/** Atomic (temp file + rename): the workers read run.json while the supervisor keeps updating it. */
function saveRun(runsRoot: string, record: RunRecord): RunRecord {
  const path = runFilePath(runsRoot, record.runId);
  const tempPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  renameSync(tempPath, path);
  return record;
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
  readonly model?: string | null;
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
    runHours: input.runHours,
    activeSeconds: 0,
    activeCheckpointAt: now.toISOString(),
    deadlineAt: new Date(now.getTime() + Math.round(input.runHours * MS_PER_HOUR)).toISOString(),
    maxUsd: input.maxUsd,
    baseCommit: input.baseCommit,
    targetRepoPath: input.targetRepoPath,
    fakeModel: input.fakeModel,
    model: input.model ?? null,
    status: "running",
  };
  mkdirSync(join(runsRoot, input.runId), { recursive: true });
  return saveRun(runsRoot, record);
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

function runHoursOf(record: RunRecord): number {
  return record.runHours ?? (Date.parse(record.deadlineAt) - Date.parse(record.startedAt)) / MS_PER_HOUR;
}

/** The settings the run was started with (or last switched to). */
export function recordedSettings(record: RunRecord): RecordedSettings {
  return { model: record.model, fakeModel: record.fakeModel, maxUsd: record.maxUsd, runHours: runHoursOf(record) };
}

/** Saves the settings a resumed session uses; call before resumeRun, which works out the time left from runHours. */
export function saveRunSettings(runsRoot: string, runId: string, settings: RunSettings): RunRecord {
  return saveRun(runsRoot, { ...loadRun(runsRoot, runId), ...settings });
}

/** Adds the time since the last checkpoint to activeSeconds; a stopped run is never charged. */
function chargeActiveTime(record: RunRecord, now: Date): RunRecord {
  if (record.status !== "running" || record.activeCheckpointAt === undefined) return record;
  const elapsedMs = Math.max(0, now.getTime() - Date.parse(record.activeCheckpointAt));
  const activeSeconds = Math.round((record.activeSeconds ?? 0) * 1000 + elapsedMs) / 1000;
  return { ...record, activeSeconds, activeCheckpointAt: now.toISOString() };
}

/** Persists the active time so far. Called on every supervisor poll, so a kill -9 loses at most one interval. */
export function recordActiveTime(runsRoot: string, runId: string, now: Date = new Date()): RunRecord {
  return saveRun(runsRoot, chargeActiveTime(loadRun(runsRoot, runId), now));
}

/** Marks a run stopped (deadline reached, budget exhausted, or an explicit stop) with a short reason. */
export function markRunStopped(runsRoot: string, runId: string, stopReason: string, now: Date = new Date()): RunRecord {
  const record = chargeActiveTime(loadRun(runsRoot, runId), now);
  return saveRun(runsRoot, { ...record, status: "stopped", stopReason });
}

/**
 * Active seconds of a run recorded before activeSeconds existed, from its events.jsonl: each session
 * (run_started / run_resumed) lasts until the last event before the next one starts.
 */
function activeSecondsFromEvents(runsRoot: string, runId: string): number {
  const path = join(runsRoot, runId, "events.jsonl");
  if (!existsSync(path)) return 0;
  let activeMs = 0;
  let previousMs: number | null = null;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.length === 0) continue;
    const event = JSON.parse(line) as { timestamp: string; type: string };
    const atMs = Date.parse(event.timestamp);
    const startsSession = event.type === "run_started" || event.type === "run_resumed";
    if (previousMs !== null && !startsSession) activeMs += Math.max(0, atMs - previousMs);
    previousMs = atMs;
  }
  return activeMs / 1000;
}

export interface ResumedRun {
  readonly record: RunRecord;
  readonly activeHours: number;
  /** 0 when the run's active time is already used up: the run stays stopped with deadline_reached. */
  readonly remainingHours: number;
  /** Why the previous session stopped; null when it was killed before it could record a reason. */
  readonly previousStopReason: string | null;
}

/**
 * Starts a new session of an existing run: deadline = now + (runHours - active hours so far). The
 * time since the previous session ended (a stop, or the last checkpoint before a kill) is not charged.
 */
export function resumeRun(runsRoot: string, runId: string, now: Date = new Date()): ResumedRun {
  const { stopReason: previousStopReason, ...previous } = loadRun(runsRoot, runId);
  const runHours = runHoursOf(previous);
  const activeSeconds = previous.activeSeconds ?? activeSecondsFromEvents(runsRoot, runId);
  const remainingMs = Math.max(0, Math.round(runHours * MS_PER_HOUR - activeSeconds * 1000));
  const base: RunRecord = { ...previous, runHours, activeSeconds };
  const record: RunRecord =
    remainingMs === 0
      ? { ...base, status: "stopped", stopReason: "deadline_reached" }
      : {
          ...base,
          status: "running",
          activeCheckpointAt: now.toISOString(),
          deadlineAt: new Date(now.getTime() + remainingMs).toISOString(),
        };
  return {
    record: saveRun(runsRoot, record),
    activeHours: (activeSeconds * 1000) / MS_PER_HOUR,
    remainingHours: remainingMs / MS_PER_HOUR,
    previousStopReason: previousStopReason ?? null,
  };
}

/** True once `now` has passed the current session's deadline. */
export function isPastDeadline(record: Pick<RunRecord, "deadlineAt">, now: Date = new Date()): boolean {
  return now.getTime() >= Date.parse(record.deadlineAt);
}
