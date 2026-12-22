#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config/env.js";
import { QueueStore } from "../queue/QueueStore.js";
import type { TaskState } from "../queue/types.js";

const TERMINAL_STATES: readonly TaskState[] = ["fixed", "needs_human", "broken", "unstable_environment"];
const TERMINAL_EVENT_TYPE: Record<string, string> = {
  fixed: "fixed",
  needs_human: "needs_human",
  broken: "marked_broken",
  unstable_environment: "marked_unstable_environment",
};

export interface EventRecord {
  readonly timestamp: string;
  readonly agent: string;
  readonly task: string | null;
  readonly type: string;
  readonly detail: string;
}

export function readEvents(eventsPath: string): EventRecord[] {
  return readFileSync(eventsPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as EventRecord);
}

export interface ReconcileReport {
  readonly ok: boolean;
  readonly violations: readonly string[];
}

/**
 * The pull-the-plug drill's core check: after a kill -9 and a resume, nothing may have "finished"
 * (reached a terminal task state) during the dead window when no Night Shift process was running
 * at all, and every terminal state the DB shows must be explained by a matching event the system
 * actually logged — never a state that silently appeared with no recorded action behind it.
 *
 * `deadWindowStart`/`deadWindowEnd` are the kill time and the resumed run's first logged event;
 * nothing can legitimately complete strictly between them, since no process existed in that gap.
 */
export function reconcileNoTaskFinishedDuringGap(
  queue: QueueStore,
  events: readonly EventRecord[],
  deadWindowStart: string,
  deadWindowEnd: string
): ReconcileReport {
  const violations: string[] = [];
  const startMs = Date.parse(deadWindowStart);
  const endMs = Date.parse(deadWindowEnd);

  for (const task of queue.listAll()) {
    if (!TERMINAL_STATES.includes(task.state)) continue;

    const updatedMs = Date.parse(task.updatedAt);
    if (updatedMs > startMs && updatedMs < endMs) {
      violations.push(`${task.testId}: reached terminal state "${task.state}" at ${task.updatedAt}, inside the dead window (${deadWindowStart} .. ${deadWindowEnd}) when no process was running.`);
      continue;
    }

    const expectedType = TERMINAL_EVENT_TYPE[task.state];
    const hasMatchingEvent = events.some((event) => event.task === task.testId && event.type === expectedType);
    if (!hasMatchingEvent) {
      violations.push(`${task.testId}: is "${task.state}" in the database, but no "${expectedType}" event for it was ever logged.`);
    }
  }

  return { ok: violations.length === 0, violations };
}

/** Finds the first event timestamp strictly after `afterIso`, or null if none (resume logged nothing yet). */
export function firstEventAfter(events: readonly EventRecord[], afterIso: string): string | null {
  const afterMs = Date.parse(afterIso);
  const after = events.filter((event) => Date.parse(event.timestamp) > afterMs).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  return after[0]?.timestamp ?? null;
}

async function main(): Promise<void> {
  const runId = process.argv[2];
  const killAt = process.argv[3];
  if (!runId || !killAt) {
    process.stderr.write("usage: reconcile <run-id> <kill-iso-timestamp>\n");
    process.exitCode = 2;
    return;
  }

  // Validate runId to prevent path traversal: must not contain '..' or '/' or be absolute
  if (runId.includes('..') || runId.startsWith('/') || runId.match(/^\//)) {
    process.stderr.write("Error: invalid run-id. Path traversal is not allowed.\n");
    process.exitCode = 2;
    return;
  }

  const config = loadConfig();
  const eventsPath = join(config.runsRoot, runId, "events.jsonl");
  // Resolve and verify the final path is under the runs root to block traversal via '..'
  const resolvedPath = resolve(eventsPath);
  if (!resolvedPath.startsWith(resolve(config.runsRoot))) {
    process.stderr.write("Error: run-id resolves outside allowed directory.\n");
    process.exitCode = 2;
    return;
  }
  const events = readEvents(eventsPath);
  // Not simply the first event: the killed session's own last events (worker_orphaned) can land just after the kill.
  const resumes = events.filter((event) => event.type === "run_resumed");
  const resumedAt = firstEventAfter(resumes, killAt) ?? new Date().toISOString();

  const queue = new QueueStore(join(config.runsRoot, runId, "queue.sqlite"));
  try {
    const report = reconcileNoTaskFinishedDuringGap(queue, events, killAt, resumedAt);
    if (report.ok) {
      console.log("PASS: no task finished during the dead window; every terminal state is logged.");
    } else {
      console.log("FAIL:");
      for (const violation of report.violations) console.log(`  - ${violation}`);
    }
    process.exitCode = report.ok ? 0 : 1;
  } finally {
    queue.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    process.stderr.write(`reconcile: fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 2;
  });
}
