#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config/env.js";
import { QueueStore } from "../queue/QueueStore.js";
import { resolveRunDir, runIdProblem } from "../supervisor/paths.js";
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

const USAGE = "usage: npm run reconcile -- <run-id> <kill-iso-timestamp>   (e.g. run-20261222-161000 2026-12-22T16:30:00.000Z)";
/** An ISO 8601 date-time as Date#toISOString() writes it (the drill's KILL_AT), with or without milliseconds. */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

export interface ReconcileArgs {
  readonly runId: string;
  readonly killAt: string;
}

/** The two arguments, checked: a real run id (no path) and a real timestamp. Otherwise a message to print. */
export function parseReconcileArgs(argv: readonly string[]): ReconcileArgs | string {
  const [runId, killAt, ...extra] = argv;
  if (!runId || !killAt || extra.length > 0) return USAGE;
  const problem = runIdProblem(runId);
  if (problem) return `${problem}.`;
  if (!ISO_TIMESTAMP.test(killAt) || Number.isNaN(Date.parse(killAt))) return `${JSON.stringify(killAt.slice(0, 40))} is not an ISO timestamp (e.g. 2026-12-22T16:30:00.000Z).`;
  return { runId, killAt };
}

/**
 * The command: reads only `<runsRoot>/<run-id>/events.jsonl` and `queue.sqlite`, where the folder is
 * checked by resolveRunDir (one level inside the runs folder, never a symlink out of it). Returns the
 * exit code: 0 pass, 1 fail, 2 bad arguments or a missing run.
 */
export function runReconcile(argv: readonly string[], runsRoot: string, out: (line: string) => void, err: (line: string) => void): number {
  const args = parseReconcileArgs(argv);
  if (typeof args === "string") {
    err(args);
    return 2;
  }
  let runDir: string;
  try {
    runDir = resolveRunDir(runsRoot, args.runId);
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}.`);
    return 2;
  }
  const eventsPath = join(runDir, "events.jsonl");
  const queuePath = join(runDir, "queue.sqlite");
  // Checked first: opening a missing queue would create an empty one.
  for (const path of [eventsPath, queuePath]) {
    if (!existsSync(path)) {
      err(`${args.runId} has no ${basename(path)} in the runs folder.`);
      return 2;
    }
  }
  const events = readEvents(eventsPath);
  // Not simply the first event: the killed session's own last events (worker_orphaned) can land just after the kill.
  const resumes = events.filter((event) => event.type === "run_resumed");
  const resumedAt = firstEventAfter(resumes, args.killAt) ?? new Date().toISOString();

  const queue = new QueueStore(queuePath);
  try {
    const report = reconcileNoTaskFinishedDuringGap(queue, events, args.killAt, resumedAt);
    if (report.ok) {
      out("PASS: no task finished during the dead window; every terminal state is logged.");
    } else {
      out("FAIL:");
      for (const violation of report.violations) out(`  - ${violation}`);
    }
    return report.ok ? 0 : 1;
  } finally {
    queue.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.exitCode = runReconcile(
      process.argv.slice(2),
      loadConfig().runsRoot,
      (line) => console.log(line),
      (line) => process.stderr.write(`${line}\n`)
    );
  } catch (error) {
    process.stderr.write(`reconcile: fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
