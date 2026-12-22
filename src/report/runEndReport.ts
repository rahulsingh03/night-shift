import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { EventInput } from "../events/EventLog.js";
import { generateReport, type GenerateOptions, type GenerateResult } from "./generateReport.js";
import { makeRedactor } from "./redact.js";
import type { ReportData } from "./reportData.js";

export interface RunEndReportOptions {
  readonly runsRoot: string;
  readonly runId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly nightShiftRoot: string;
  /** The supervisor's work root: the report's temp copy goes under it, so its read-only git calls pass the work-root guard. */
  readonly workRoot: string;
  readonly events: { write(event: EventInput): unknown };
  /** Injectable for tests. */
  readonly generate?: (options: GenerateOptions) => GenerateResult;
}

/** On success, `data` is the exact (redacted) data embedded in the HTML, for the Discord message. */
export type RunEndReport = { readonly ok: true; readonly url: string; readonly data: ReportData } | { readonly ok: false; readonly reason: string };

/**
 * The supervisor's last step when a run ends (deadline, stop or failure): writes the HTML report and
 * logs `report_ready path=<file:// URL>`, or only `report_failed reason=...`. It never throws, so it can
 * never change how the run ended or the process's exit status.
 */
export function reportAtRunEnd(options: RunEndReportOptions): RunEndReport {
  try {
    const tempRoot = join(options.workRoot, "report-tmp");
    mkdirSync(tempRoot, { recursive: true });
    const result = (options.generate ?? generateReport)({
      runsRoot: options.runsRoot,
      runId: options.runId,
      env: options.env,
      nightShiftRoot: options.nightShiftRoot,
      tempRoot,
      // The supervisor owns this run and is ending it: write into its folder whatever run.json says.
      allowRunning: true,
    });
    options.events.write({ agent: "supervisor", task: null, type: "report_ready", detail: `path=${result.reportUrl}` });
    return { ok: true, url: result.reportUrl, data: result.data };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const firstLine = message.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "unknown error";
    const reason = makeRedactor({ env: options.env, repoRoots: [] })(firstLine).slice(0, 500);
    try {
      options.events.write({ agent: "supervisor", task: null, type: "report_failed", detail: `reason=${reason}` });
    } catch {
      // Not even the log could be written: the run's outcome still does not depend on its report.
    }
    return { ok: false, reason };
  }
}
