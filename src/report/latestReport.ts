import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Where a run's HTML report lives inside its folder: runs/<id>/report/index.html. */
export const REPORT_DIR = "report";
export const REPORT_INDEX = "index.html";
/** A redirect page in the runs folder that always leads to the newest run's report. */
export const LATEST_REPORT_FILE = "latest-report.html";

import { RUN_ID_PATTERN } from "../supervisor/paths.js";

export { RUN_ID_PATTERN };

function startedAtOf(runDir: string): string {
  try {
    const startedAt = (JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as { startedAt?: unknown }).startedAt;
    return typeof startedAt === "string" ? startedAt : "";
  } catch {
    return "";
  }
}

/** The run folders in `runsRoot`, oldest first: by run.json startedAt, then by folder name. */
export function listRunIds(runsRoot: string): string[] {
  if (!existsSync(runsRoot)) return [];
  return readdirSync(runsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && RUN_ID_PATTERN.test(entry.name))
    .filter((entry) => existsSync(join(runsRoot, entry.name, "run.json")) || existsSync(join(runsRoot, entry.name, "events.jsonl")))
    .map((entry) => ({ id: entry.name, startedAt: startedAtOf(join(runsRoot, entry.name)) }))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id))
    .map((run) => run.id);
}

export function newestRunId(runsRoot: string): string | null {
  return listRunIds(runsRoot).at(-1) ?? null;
}

export function reportIndexPath(runsRoot: string, runId: string): string {
  return join(runsRoot, runId, REPORT_DIR, REPORT_INDEX);
}

/** The redirect page's HTML: a relative link only, so it works from any folder with no server. */
export function latestReportHtml(runId: string): string {
  const href = `${encodeURIComponent(runId)}/${REPORT_DIR}/${REPORT_INDEX}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="0; url=${href}">
<meta name="referrer" content="no-referrer">
<title>Night Shift · latest report</title>
</head>
<body>
<p>Opening the latest Night Shift report: <a href="${href}">${runId}</a>.</p>
</body>
</html>
`;
}

/**
 * Rewrites runs/latest-report.html to point at the newest run that has a report. Written to a temp
 * file and renamed, so a reader never sees half a page. Returns the page's path and run, or null when
 * no run has a report yet (then nothing is written).
 */
export function writeLatestReport(runsRoot: string): { readonly path: string; readonly runId: string } | null {
  const runId = listRunIds(runsRoot)
    .filter((id) => existsSync(reportIndexPath(runsRoot, id)))
    .at(-1);
  if (!runId) return null;
  const path = join(runsRoot, LATEST_REPORT_FILE);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, latestReportHtml(runId), "utf8");
  renameSync(temp, path);
  return { path, runId };
}
