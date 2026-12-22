import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { NightShiftEvent } from "./EventLog.js";

/** The human-readable log shared by all runs: <runsRoot>/night-shift.log. */
export function humanLogPath(runsRoot: string): string {
  return join(runsRoot, "night-shift.log");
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
    appendFileSync(logPath, `${event.timestamp} run=${runId} ${event.type} ${oneLine}\n`, "utf8");
  } catch {
    // the human log is a convenience only
  }
}
