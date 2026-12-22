#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRunsRoot } from "../config/env.js";
import { loadRepoDotenv } from "../config/loadDotenv.js";
import { buildDiscordPayload, loadReportData, planAttachments, readAttachments, sendDiscord, validateWebhookUrl, type SendOptions } from "../report/discord.js";
import { newestRunId } from "../report/latestReport.js";

const USAGE = "usage: npm run nightshift:notify -- [run-id] [--discord] [--dry-run] [--no-attach] [--runs-root <dir>]   (default run: the newest)";

export interface NotifyArgs {
  readonly runId: string | null;
  readonly discord: boolean;
  readonly dryRun: boolean;
  readonly attach: boolean;
  readonly runsRoot: string | null;
}

export function parseNotifyArgs(argv: readonly string[]): NotifyArgs | string {
  let runId: string | null = null;
  let discord = false;
  let dryRun = false;
  let attach = true;
  let runsRoot: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--discord") discord = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--no-attach") attach = false;
    else if (arg === "--runs-root") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) return "--runs-root needs a folder.";
      runsRoot = value;
      i += 1;
    } else if (arg.startsWith("--")) return `Unknown option ${arg}.`;
    else if (runId === null) runId = arg;
    else return `Unexpected argument ${arg}.`;
  }
  return { runId, discord, dryRun, attach, runsRoot };
}

export interface NotifyDeps {
  readonly log: (line: string) => void;
  readonly send?: SendOptions;
  readonly maxAttachmentBytes?: number;
}

/**
 * Posts a run's morning report to Discord, read-only: it reads the report the run already has
 * (runs/<id>/report/index.html, its embedded JSON) and changes nothing in the run or its queue.
 */
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, deps: NotifyDeps): Promise<number> {
  const { log } = deps;
  const args = parseNotifyArgs(argv);
  if (typeof args === "string") {
    log(`${args}\n${USAGE}`);
    return 2;
  }
  const webhookSet = Boolean(env.DISCORD_WEBHOOK_URL?.trim());
  if (!webhookSet && !args.dryRun) {
    log("DISCORD_WEBHOOK_URL is not set (in .env or the environment), so there is nowhere to send the report. See the README, \"Morning report\", to create a webhook; --dry-run shows the message without sending it.");
    return 1;
  }
  const webhook = validateWebhookUrl(env.DISCORD_WEBHOOK_URL);
  if (webhookSet && !webhook.ok && !args.dryRun) {
    log(`${webhook.reason}.`);
    return 1;
  }

  const runsRoot = args.runsRoot ? resolve(args.runsRoot) : resolveRunsRoot(env);
  const runId = args.runId ?? newestRunId(runsRoot);
  if (runId === null) {
    log(`No runs found in ${runsRoot}.`);
    return 1;
  }
  const data = loadReportData(runsRoot, runId);
  if (!data) {
    log(`${runId} has no report yet (runs/${runId}/report/index.html). Make it with: npm run nightshift:report -- ${runId}`);
    return 1;
  }

  const attachments = planAttachments(runsRoot, runId, args.attach, deps.maxAttachmentBytes);
  const payload = buildDiscordPayload(data, { env, attachments, reportUrl: env.REPORT_URL });
  if (args.dryRun) {
    const preview = {
      webhook: webhookSet ? "<redacted>" : "<not set>",
      ...(webhookSet && !webhook.ok ? { webhookProblem: webhook.reason } : {}),
      attachments: attachments.map((a) => ({ filename: a.filename, bytes: a.bytes, attached: a.include, ...(a.note ? { note: a.note } : {}) })),
      payload,
    };
    log(JSON.stringify(preview, null, 2));
    log("Dry run: nothing was sent.");
    return 0;
  }
  if (!webhook.ok) return 1; // unreachable: handled above, kept for the type
  const result = await sendDiscord(webhook.url, payload, readAttachments(attachments), deps.send);
  if (result.ok) {
    log(`Morning report for ${runId} posted to Discord.`);
    return 0;
  }
  log(`Discord message not sent: ${result.reason}.`);
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  loadRepoDotenv();
  main(process.argv.slice(2), process.env, { log: (line) => console.log(line) })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`notify: fatal: ${error instanceof Error ? error.name : "error"}\n`);
      process.exitCode = 1;
    });
}
