#!/usr/bin/env node
import { tmpdir } from "node:os";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NIGHTSHIFT_PACKAGE_ROOT, resolveRunsRoot } from "../config/env.js";
import { loadRepoDotenv } from "../config/loadDotenv.js";
import { generateReport, ReportError } from "../report/generateReport.js";
import { buildNotifySummary, postNotifications, type FetchLike } from "../report/notify.js";
import { makeRedactor } from "../report/redact.js";
import { configureWorkRoot } from "../workspace/workRoot.js";

const USAGE = "usage: npm run nightshift:report -- <run-id> [--notify] [--out <dir>] [--runs-root <dir>]";

export interface ReportArgs {
  readonly runId: string;
  readonly notify: boolean;
  readonly outDir: string | null;
  readonly runsRoot: string | null;
}

export function parseReportArgs(argv: readonly string[]): ReportArgs | string {
  let runId: string | null = null;
  let notify = false;
  let outDir: string | null = null;
  let runsRoot: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--notify") notify = true;
    else if (arg === "--out" || arg === "--runs-root") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) return `${arg} needs a folder.`;
      if (arg === "--out") outDir = value;
      else runsRoot = value;
      i += 1;
    } else if (arg.startsWith("--")) return `Unknown option ${arg}.`;
    else if (runId === null) runId = arg;
    else return `Unexpected argument ${arg}.`;
  }
  if (runId === null) return "Missing the run id.";
  return { runId, notify, outDir, runsRoot };
}

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, fetchImpl: FetchLike, log: (line: string) => void): Promise<number> {
  const args = parseReportArgs(argv);
  if (typeof args === "string") {
    log(`${args}\n${USAGE}`);
    return 2;
  }
  const runsRoot = args.runsRoot ? resolve(args.runsRoot) : resolveRunsRoot(env);
  const redact = makeRedactor({ env, repoRoots: [NIGHTSHIFT_PACKAGE_ROOT] });
  try {
    const result = generateReport({ runsRoot, runId: args.runId, env, nightShiftRoot: NIGHTSHIFT_PACKAGE_ROOT, ...(args.outDir ? { outDir: resolve(args.outDir) } : {}) });
    const shown = (path: string): string => {
      const fromHere = relative(process.cwd(), path);
      return redact(fromHere && !fromHere.startsWith("..") ? fromHere : path);
    };
    log(`Wrote ${shown(result.htmlPath)}`);
    log(`      ${shown(result.markdownPath)}`);
    log(`      ${shown(result.jsonPath)}`);
    if (args.notify) {
      if (!env.DISCORD_WEBHOOK_URL?.trim() && !env.SLACK_WEBHOOK_URL?.trim()) {
        log("--notify: neither DISCORD_WEBHOOK_URL nor SLACK_WEBHOOK_URL is set; nothing was sent.");
      } else {
        const summary = buildNotifySummary(result.data, shown(result.htmlPath));
        for (const outcome of await postNotifications(env, summary, fetchImpl)) log(outcome.message);
      }
    }
    return 0;
  } catch (error) {
    let message = `Report failed: ${String(error)}`;
    if (error instanceof ReportError) message = error.message;
    else if (error instanceof Error) message = `Report failed: ${error.message}`;
    log(redact(message));
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  loadRepoDotenv();
  // The report's only process is read-only git, run in its temp copy of the run folder, which lives
  // under the OS temp folder: never in the target's checkout or in the live run's .work.
  configureWorkRoot(tmpdir());
  const fetchImpl: FetchLike = (url, init) => fetch(url, init);
  main(process.argv.slice(2), process.env, fetchImpl, (line) => console.log(line))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`report: fatal: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
