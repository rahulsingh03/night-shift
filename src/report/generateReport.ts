import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { REPORT_DIR, REPORT_INDEX, RUN_ID_PATTERN, writeLatestReport } from "./latestReport.js";
import { makeRedactor, redactDeep } from "./redact.js";
import { buildReportData, type ConfidenceMode, type NeedsOrder, type ReportData } from "./reportData.js";
import { renderHtml } from "./renderHtml.js";
import { renderMarkdown } from "./renderMarkdown.js";
import { nightShiftHead, openTargetGit } from "./targetGit.js";

export class ReportError extends Error {
  override readonly name = "ReportError";
}

export interface GenerateOptions {
  readonly runsRoot: string;
  readonly runId: string;
  /** Where to write report/index.html, morning-report.md and .json; default the run's own folder (refused while the run is still running). */
  readonly outDir?: string;
  /** Write into the run's folder even if run.json still says running: only the supervisor ending that run sets this. */
  readonly allowRunning?: boolean;
  /** Whose secret-looking values are redacted from every output. */
  readonly env: NodeJS.ProcessEnv;
  readonly nightShiftRoot: string;
  readonly now?: Date;
  readonly confidence?: ConfidenceMode;
  readonly needsOrder?: NeedsOrder;
  /** Parent of the temp copy; default the OS temp folder. */
  readonly tempRoot?: string;
  /** Home folder shown as `~`; default the OS one (tests plant their own). */
  readonly home?: string;
}

export interface GenerateResult {
  readonly outDir: string;
  /** <outDir>/report/index.html */
  readonly htmlPath: string;
  /** htmlPath as an absolute, percent-encoded file:// URL, clickable in a terminal. */
  readonly reportUrl: string;
  readonly markdownPath: string;
  readonly jsonPath: string;
  /** runs/latest-report.html when it was rewritten, else null. */
  readonly latestPath: string | null;
  /** Redacted: safe to print, embed or send. */
  readonly data: ReportData;
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

/**
 * Writes report/index.html, morning-report.md and .json for one run, then points runs/latest-report.html
 * at the newest run's report. The run folder is copied to a temp folder
 * first and only the copy is read (its SQLite files may still be open in a live run); the copy is
 * always removed. Every string passes through the redactor before anything is written.
 */
export function generateReport(options: GenerateOptions): GenerateResult {
  const { runId } = options;
  if (!RUN_ID_PATTERN.test(runId) || runId.includes("..")) throw new ReportError(`"${runId}" is not a run id (expected e.g. run-20261222-161000).`);
  if (!isAbsolute(options.runsRoot)) throw new ReportError("The runs folder must be an absolute path.");
  const source = join(options.runsRoot, runId);
  if (!existsSync(source)) throw new ReportError(`No run folder for ${runId} in the runs folder.`);

  const snapshotRoot = mkdtempSync(join(options.tempRoot ?? tmpdir(), "nightshift-report-"));
  try {
    const copy = join(snapshotRoot, runId);
    cpSync(source, copy, { recursive: true });

    let run: { status?: string; targetRepoPath?: string } = {};
    try {
      run = JSON.parse(readFileSync(join(copy, "run.json"), "utf8")) as typeof run;
    } catch {
      // Missing or unreadable: the report says what is not recorded.
    }
    if (!options.outDir && !options.allowRunning && run.status === "running") {
      throw new ReportError(`${runId} is still running (run.json status=running); its folder is left alone. Pass --out <dir> to write the report somewhere else.`);
    }

    const target = run.targetRepoPath && isAbsolute(run.targetRepoPath) ? run.targetRepoPath : null;
    const data = buildReportData({
      runDir: copy,
      runId,
      git: target ? openTargetGit(target, snapshotRoot) : null,
      nightShiftCommit: nightShiftHead(options.nightShiftRoot, snapshotRoot),
      now: options.now ?? new Date(),
      ...(options.confidence ? { confidence: options.confidence } : {}),
      ...(options.needsOrder ? { needsOrder: options.needsOrder } : {}),
    });

    const redact = makeRedactor({
      env: options.env,
      repoRoots: [target, options.nightShiftRoot, dirname(options.runsRoot), snapshotRoot].filter((root): root is string => typeof root === "string"),
      ...(options.home ? { home: options.home } : {}),
    });
    const safe = redactDeep(data, redact);

    const outDir = resolve(options.outDir ?? source);
    const reportDir = join(outDir, REPORT_DIR);
    mkdirSync(reportDir, { recursive: true });
    // A relative link is kept only when it gives nothing away; from far outside the repo it would spell out
    // the folders in between (e.g. the home directory), so the README is then named without a link.
    const relativeReadme = toPosix(relative(reportDir, join(options.nightShiftRoot, "README.md"))) || "README.md";
    const readmeHref = redact(relativeReadme) === relativeReadme ? relativeReadme : null;
    const htmlPath = join(reportDir, REPORT_INDEX);
    const markdownPath = join(outDir, "morning-report.md");
    const jsonPath = join(outDir, "morning-report.json");
    writeFileSync(htmlPath, renderHtml(safe, { readmeHref }), "utf8");
    writeFileSync(markdownPath, renderMarkdown(safe), "utf8");
    writeFileSync(jsonPath, `${JSON.stringify(safe.morning, null, 2)}\n`, "utf8");
    let latestPath: string | null = null;
    try {
      latestPath = writeLatestReport(options.runsRoot)?.path ?? null;
    } catch {
      // A convenience page only: the report itself is written.
    }
    return { outDir, htmlPath, reportUrl: pathToFileURL(htmlPath).href, markdownPath, jsonPath, latestPath, data: safe };
  } finally {
    rmSync(snapshotRoot, { recursive: true, force: true });
  }
}
