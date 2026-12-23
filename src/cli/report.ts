#!/usr/bin/env node
import { tmpdir } from "node:os";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NIGHTSHIFT_PACKAGE_ROOT, resolveRunsRoot } from "../config/env.js";
import { loadRepoDotenv } from "../config/loadDotenv.js";
import { generateReport, ReportError } from "../report/generateReport.js";
import { newestRunId } from "../report/latestReport.js";
import { buildNotifySummary, postNotifications, type FetchLike } from "../report/notify.js";
import { openInBrowser, type OpenResult } from "../report/openReport.js";
import { makeRedactor } from "../report/redact.js";
import { buildDiscordPayload, planAttachments, readAttachments, sendDiscord, validateWebhookUrl, type SendOptions } from "../report/discord.js";
import type { ReportData } from "../report/reportData.js";
import { serveReport, waitForStopSignal } from "../report/serveReport.js";
import { linkLines } from "../report/terminalLink.js";
import { configureWorkRoot } from "../workspace/workRoot.js";

const USAGE =
  "usage: npm run nightshift:report -- [run-id] [--serve] [--port N] [--open | --no-open] [--notify] [--out <dir>] [--runs-root <dir>]   (default run: the newest)";

export interface ReportArgs {
  /** Null: the newest run in the runs folder. */
  readonly runId: string | null;
  readonly notify: boolean;
  readonly open: boolean;
  readonly serve: boolean;
  /** Null: a random free port in 10000-15000. 0: one the OS assigns. */
  readonly port: number | null;
  readonly outDir: string | null;
  readonly runsRoot: string | null;
}

function parsePort(value: string | undefined): number | null {
  if (!value || !/^\d{1,5}$/.test(value)) return null;
  const port = Number(value);
  return port <= 65535 ? port : null;
}

export function parseReportArgs(argv: readonly string[]): ReportArgs | string {
  let runId: string | null = null;
  let notify = false;
  let open: boolean | null = null;
  let serve = false;
  let port: number | null = null;
  let outDir: string | null = null;
  let runsRoot: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--notify") notify = true;
    else if (arg === "--open") open = true;
    else if (arg === "--no-open") open = false;
    else if (arg === "--serve") serve = true;
    else if (arg === "--port") {
      port = parsePort(argv[i + 1]);
      if (port === null) return "--port needs a number from 0 to 65535.";
      i += 1;
    } else if (arg === "--out" || arg === "--runs-root") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) return `${arg} needs a folder.`;
      if (arg === "--out") outDir = value;
      else runsRoot = value;
      i += 1;
    } else if (arg.startsWith("--")) return `Unknown option ${arg}.`;
    else if (runId === null) runId = arg;
    else return `Unexpected argument ${arg}.`;
  }
  if (port !== null && !serve) return "--port only applies with --serve.";
  // --serve is always run by hand, so it opens the browser unless --no-open says not to.
  return { runId, notify, open: open ?? serve, serve, port, outDir, runsRoot };
}

export interface ReportDeps {
  readonly fetch: FetchLike;
  readonly log: (line: string) => void;
  /** Opens a file:// URL; may fail or throw, which is never fatal. */
  readonly open?: (url: string) => Promise<OpenResult>;
  /** Tests only: how the Discord message is sent. */
  readonly discord?: SendOptions;
  /** Whether stdout is a terminal (default process.stdout.isTTY): escape sequences only then. */
  readonly isTTY?: boolean;
  /** With --serve: resolves when the server should stop (default: the first SIGINT or SIGTERM). */
  readonly waitForStop?: () => Promise<unknown>;
  /** With --serve: called once the server listens, with its URL (tests use it to make requests). */
  readonly onServing?: (url: string) => void;
}

/** The same Discord message as nightshift:notify, from the report just written. Returns a line to print. */
async function postDiscord(env: NodeJS.ProcessEnv, runsRoot: string, runId: string, data: ReportData, send: SendOptions | undefined): Promise<string> {
  const webhook = validateWebhookUrl(env.DISCORD_WEBHOOK_URL);
  if (!webhook.ok) return `Discord: ${webhook.reason}.`;
  const attachments = planAttachments(runsRoot, runId, true);
  const payload = buildDiscordPayload(data, { env, attachments, reportUrl: env.REPORT_URL });
  const result = await sendDiscord(webhook.url, payload, readAttachments(attachments), send);
  return result.ok ? "Discord: morning report posted." : `Discord: not sent (${result.reason}).`;
}

async function tryOpen(url: string, open: NonNullable<ReportDeps["open"]>): Promise<string | null> {
  try {
    const result = await open(url);
    return result.ok ? null : result.message;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function openOrSay(url: string, deps: ReportDeps, redact: (text: string) => string): Promise<void> {
  const failure = await tryOpen(url, deps.open ?? openInBrowser);
  if (failure) deps.log(`Could not open a browser (${redact(failure)}); open the link instead: ${url}`);
}

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, deps: ReportDeps): Promise<number> {
  const { log } = deps;
  const args = parseReportArgs(argv);
  if (typeof args === "string") {
    log(`${args}\n${USAGE}`);
    return 2;
  }
  const runsRoot = args.runsRoot ? resolve(args.runsRoot) : resolveRunsRoot(env);
  const redact = makeRedactor({ env, repoRoots: [NIGHTSHIFT_PACKAGE_ROOT] });
  const runId = args.runId ?? newestRunId(runsRoot);
  if (runId === null) {
    log(`No runs found in ${runsRoot}. Start one with npm run nightshift, or name a run id.`);
    return 1;
  }
  try {
    const result = generateReport({ runsRoot, runId, env, nightShiftRoot: NIGHTSHIFT_PACKAGE_ROOT, ...(args.outDir ? { outDir: resolve(args.outDir) } : {}) });
    const shown = (path: string): string => {
      const fromHere = relative(process.cwd(), path);
      return redact(fromHere && !fromHere.startsWith("..") ? fromHere : path);
    };
    log(`Report for ${runId}:`);
    log(`  ${shown(result.markdownPath)}`);
    log(`  ${shown(result.jsonPath)}`);
    if (result.latestPath) log(`  ${shown(result.latestPath)} (always opens the newest run's report)`);
    if (args.notify) {
      if (!env.DISCORD_WEBHOOK_URL?.trim() && !env.SLACK_WEBHOOK_URL?.trim()) {
        log("--notify: neither DISCORD_WEBHOOK_URL nor SLACK_WEBHOOK_URL is set; nothing was sent.");
      } else {
        if (env.DISCORD_WEBHOOK_URL?.trim()) log(await postDiscord(env, runsRoot, runId, result.data, deps.discord));
        const summary = buildNotifySummary(result.data, shown(result.htmlPath));
        for (const outcome of await postNotifications(env, summary, deps.fetch)) log(outcome.message);
      }
    }
    const isTTY = deps.isTTY ?? Boolean(process.stdout.isTTY);
    // The absolute path, alone on its own line.
    log("Report file:");
    log(result.htmlPath);
    if (args.serve) {
      // Serves runs/<id>/report/ only (the outDir's report/ with --out); never started without --serve.
      const running = await serveReport(dirname(result.htmlPath), args.port);
      log(`Report: ${running.url}`);
      for (const line of linkLines(running.url, isTTY, env).slice(0, -1)) log(line);
      log("Serving only this run's report folder, on 127.0.0.1. Press Ctrl-C to stop.");
      if (args.open) await openOrSay(running.url, deps, redact);
      deps.onServing?.(running.url);
      await (deps.waitForStop ?? waitForStopSignal)();
      await running.close();
      log("Server stopped.");
      return 0;
    }
    if (args.open) await openOrSay(result.reportUrl, deps, redact);
    // Last, so the link is easy to find and click: the file:// URL on its own line.
    log("Report ready:");
    for (const line of linkLines(result.reportUrl, isTTY, env)) log(line);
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
  // The report's only processes are read-only git, run in its temp copy of the run folder, and the
  // browser opener; both start from the OS temp folder, never the target's checkout or a live run's .work.
  configureWorkRoot(tmpdir());
  const deps: ReportDeps = { fetch: (url, init) => fetch(url, init), log: (line) => console.log(line) };
  main(process.argv.slice(2), process.env, deps)
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`report: fatal: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
