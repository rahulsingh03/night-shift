import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NightShiftEvent } from "../events/EventLog.js";
import { parseIgnoredFlaky } from "../verifier/ignoredFlaky.js";
import { loadRun } from "../supervisor/RunStore.js";
import { SpendLedger, spendSummary } from "../supervisor/spendLedger.js";

export const REPORT_ROLES = ["hunter", "fixer"] as const;
export type ReportRole = (typeof REPORT_ROLES)[number];

export interface RoleHealth {
  readonly crashes: number;
  readonly restarts: number;
  /** lastError of the role's most recent worker_crashed event (already redacted and capped). */
  readonly lastCrash: string | null;
}

export interface MorningReport {
  readonly runId: string;
  /** How many times the run was started or resumed; every count below spans all of them. */
  readonly sessions: number;
  readonly stopReason: string | null;
  /** Set only when the latest session failed: a failure that was later resumed is not the run's outcome. */
  readonly runFailed: string | null;
  /** spendSummary of the run's ledger, e.g. `spent=$0.42 of $5.00`; null when it was not read. */
  readonly spend: string | null;
  readonly workers: Readonly<Record<ReportRole, RoleHealth>>;
  /** Full-suite rounds run while the queue was quiet. */
  readonly soakRounds: number;
  /** Completed re-checks of fixed tests, and the tests whose fix no longer held. */
  readonly regressionChecks: number;
  readonly regressions: readonly string[];
  /** Known-flaky tests whose failures were ignored while judging some other test's fix. */
  readonly ignoredFlaky: readonly string[];
  /** Tasks per terminal-ish outcome event, counted once per test. A regressed fix counts as needs_human, not fixed. */
  readonly tasks: Readonly<Record<"confirmed_flaky" | "fixed" | "needs_human" | "marked_broken" | "marked_unstable_environment", number>>;
}

function roleOf(detail: string): string | null {
  return /\brole=(\w+)/.exec(detail)?.[1] ?? null;
}

/**
 * Builds the report from all of a run's events, across every session (start plus each --resume).
 * Crashes/restarts per role come from worker_crashed/worker_restarted. Sessions logged by older
 * versions only have `worker_exited clean=false` (still written next to worker_crashed, hence the
 * max rather than a sum) and `worker_restarting` (replaced by worker_restarted, never both).
 */
export function buildMorningReport(runId: string, events: readonly NightShiftEvent[], spend: string | null = null): MorningReport {
  const workers = Object.fromEntries(
    REPORT_ROLES.map((role) => {
      const mine = events.filter((e) => roleOf(e.detail) === role);
      const crashes = mine.filter((e) => e.type === "worker_crashed");
      const uncleanExits = mine.filter((e) => e.type === "worker_exited" && e.detail.includes("clean=false"));
      const last = crashes.at(-1);
      return [
        role,
        {
          crashes: Math.max(crashes.length, uncleanExits.length),
          restarts: mine.filter((e) => e.type === "worker_restarted" || e.type === "worker_restarting").length,
          lastCrash: last ? (/lastError=([\s\S]*)$/.exec(last.detail)?.[1] ?? null) : (uncleanExits.at(-1)?.detail ?? null),
        },
      ];
    })
  ) as Record<ReportRole, RoleHealth>;

  const tasksWith = (type: string): Set<string | null> => new Set(events.filter((e) => e.type === type).map((e) => e.task));
  const distinctTasks = (type: string): number => tasksWith(type).size;
  const regressed = tasksWith("regression_detected");
  const latestSession = events.slice(events.findLastIndex((e) => e.type === "run_resumed") + 1);
  return {
    runId,
    sessions: events.filter((e) => e.type === "run_started" || e.type === "run_resumed").length,
    stopReason: latestSession.filter((e) => e.type === "run_stopped").at(-1)?.detail ?? null,
    runFailed: latestSession.filter((e) => e.type === "run_failed").at(-1)?.detail ?? null,
    spend,
    workers,
    soakRounds: events.filter((e) => e.type === "round_finished" && e.detail.includes("mode=full_suite") && e.detail.endsWith("phase=soak")).length,
    regressionChecks: events.filter((e) => e.type === "regression_check_finished").length,
    regressions: [...regressed].filter((task) => task !== null),
    ignoredFlaky: [...new Set(events.filter((e) => e.type === "verified").flatMap((e) => parseIgnoredFlaky(e.detail)))].sort((a, b) =>
      a.localeCompare(b)
    ),
    tasks: {
      confirmed_flaky: distinctTasks("confirmed_flaky"),
      fixed: [...tasksWith("fixed")].filter((task) => !regressed.has(task)).length,
      needs_human: distinctTasks("needs_human"),
      marked_broken: distinctTasks("marked_broken"),
      marked_unstable_environment: distinctTasks("marked_unstable_environment"),
    },
  };
}

export function renderMorningReport(report: MorningReport): string {
  const lines = [
    `# Night Shift morning report: ${report.runId}`,
    "",
    `Stopped: ${report.stopReason ?? "not stopped (still running or killed)"}`,
    ...(report.runFailed ? [`**Run failed:** ${report.runFailed}`] : []),
    `Sessions: ${report.sessions} (counts below cover all of them)`,
    ...(report.spend ? [`Spend: ${report.spend}`] : []),
    "",
    "## Workers",
    "",
    "| Role | Crashes | Restarts | Last crash |",
    "| --- | --- | --- | --- |",
    ...REPORT_ROLES.map((role) => {
      const health = report.workers[role];
      const last = (health.lastCrash ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
      return `| ${role} | ${health.crashes} | ${health.restarts} | ${last} |`;
    }),
    "",
    "## Tests",
    "",
    `- Confirmed flaky: ${report.tasks.confirmed_flaky}`,
    `- Fixed: ${report.tasks.fixed}`,
    `- Needs a human: ${report.tasks.needs_human}`,
    `- Broken (report only): ${report.tasks.marked_broken}`,
    `- Unstable environment (report only): ${report.tasks.marked_unstable_environment}`,
    "",
    "## Flaky tests ignored while judging fixes",
    "",
    `ignoredFlaky: ${report.ignoredFlaky.length}`,
    ...report.ignoredFlaky.map((task) => `- ${task}`),
    "",
    "## Soak and regression watch",
    "",
    `- Soak rounds: ${report.soakRounds}`,
    `- Regression checks: ${report.regressionChecks}`,
    `- Regressions: ${report.regressions.length}`,
    ...report.regressions.map((task) => `  - ${task}`),
    "",
  ];
  return lines.join("\n");
}

/** The run's spend against its budget (run.json), or null when the run record cannot be read. */
function readSpend(runsRoot: string, runId: string): string | null {
  try {
    return spendSummary(new SpendLedger(join(runsRoot, runId, "spend.jsonl")), loadRun(runsRoot, runId).maxUsd);
  } catch {
    return null;
  }
}

/** Reads runs/<runId>/events.jsonl and writes morning-report.md and morning-report.json next to it. */
export function writeMorningReport(runsRoot: string, runId: string): MorningReport {
  const runDir = join(runsRoot, runId);
  const eventsPath = join(runDir, "events.jsonl");
  const events = existsSync(eventsPath)
    ? readFileSync(eventsPath, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as NightShiftEvent)
    : [];
  const report = buildMorningReport(runId, events, readSpend(runsRoot, runId));
  writeFileSync(join(runDir, "morning-report.md"), renderMorningReport(report), "utf8");
  writeFileSync(join(runDir, "morning-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return report;
}
