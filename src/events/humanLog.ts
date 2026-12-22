import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { NightShiftEvent } from "./EventLog.js";

/**
 * The only events night-shift.log shows. Everything else (every round and cycle, heartbeats, setup
 * steps) is in the run's events.jsonl only; the 15-minute `status` line sums the rounds up.
 */
const HUMAN_EVENT_TYPES: ReadonlySet<string> = new Set([
  "status",
  // findings
  "flake_classified",
  "marked_broken",
  "regression_detected",
  // a task changing state
  "claimed",
  "fixed",
  "retrying",
  "no_source_file",
  "needs_human",
  // crashes and restarts
  "worker_crashed",
  "worker_halted",
  "worker_orphaned",
  "worker_restarted",
  // the run itself
  "run_started",
  "run_resumed",
  "run_failed",
  "run_stopped",
  "report_ready",
  "report_failed",
  "notify_sent",
  "notify_failed",
  "startup_smoke_test_failed",
  "db_canary_failed",
]);

/** Bounds one line; the full detail is in events.jsonl. Leaves room for a crash's 500-char message. */
const MAX_LINE_DETAIL_CHARS = 700;

/** The human-readable log shared by all runs: <runsRoot>/night-shift.log. */
export function humanLogPath(runsRoot: string): string {
  return join(runsRoot, "night-shift.log");
}

export function isHumanEvent(event: NightShiftEvent): boolean {
  // A Fixer's infrastructure failure puts its task back in the queue: a state change. The Hunter's does not.
  return HUMAN_EVENT_TYPES.has(event.type) || (event.type === "infrastructure_failure" && event.agent === "fixer");
}

/** Mirrors an already-written event as one line. Never throws: events.jsonl is the record of truth. */
export function appendHumanLog(logPath: string, runId: string, event: NightShiftEvent): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    const oneLine = event.detail
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .join(" | ");
    const detail = oneLine.length > MAX_LINE_DETAIL_CHARS ? `${oneLine.slice(0, MAX_LINE_DETAIL_CHARS)}…` : oneLine;
    const task = event.task === null ? "" : ` [${event.task}]`;
    appendFileSync(logPath, `${event.timestamp} run=${runId} ${event.type}${task} ${detail}\n`, "utf8");
  } catch {
    // the human log is a convenience only
  }
}
