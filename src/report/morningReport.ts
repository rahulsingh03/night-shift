import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NightShiftEvent } from "../events/EventLog.js";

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
  readonly stopReason: string | null;
  readonly runFailed: string | null;
  readonly workers: Readonly<Record<ReportRole, RoleHealth>>;
  /** Tasks per terminal-ish outcome event, counted once per test. */
  readonly tasks: Readonly<Record<"confirmed_flaky" | "fixed" | "needs_human" | "marked_broken" | "marked_unstable_environment", number>>;
}

function roleOf(detail: string): string | null {
  return /\brole=(\w+)/.exec(detail)?.[1] ?? null;
}

/** Builds the report from a run's events: crashes/restarts per role come from worker_crashed/worker_restarted. */
export function buildMorningReport(runId: string, events: readonly NightShiftEvent[]): MorningReport {
  const workers = Object.fromEntries(
    REPORT_ROLES.map((role) => {
      const mine = events.filter((e) => roleOf(e.detail) === role);
      const crashes = mine.filter((e) => e.type === "worker_crashed");
      const last = crashes.at(-1);
      return [
        role,
        {
          crashes: crashes.length,
          restarts: mine.filter((e) => e.type === "worker_restarted").length,
          lastCrash: last ? (/lastError=([\s\S]*)$/.exec(last.detail)?.[1] ?? null) : null,
        },
      ];
    })
  ) as Record<ReportRole, RoleHealth>;

  const distinctTasks = (type: string): number => new Set(events.filter((e) => e.type === type).map((e) => e.task)).size;
  return {
    runId,
    stopReason: events.filter((e) => e.type === "run_stopped").at(-1)?.detail ?? null,
    runFailed: events.filter((e) => e.type === "run_failed").at(-1)?.detail ?? null,
    workers,
    tasks: {
      confirmed_flaky: distinctTasks("confirmed_flaky"),
      fixed: distinctTasks("fixed"),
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
  ];
  return lines.join("\n");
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
  const report = buildMorningReport(runId, events);
  writeFileSync(join(runDir, "morning-report.md"), renderMorningReport(report), "utf8");
  writeFileSync(join(runDir, "morning-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return report;
}
