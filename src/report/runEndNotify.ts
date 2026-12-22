import type { EventInput } from "../events/EventLog.js";
import { buildDiscordPayload, planAttachments, publicRedactor, readAttachments, sendDiscord, validateWebhookUrl, type SendOptions } from "./discord.js";
import type { ReportData } from "./reportData.js";

export interface RunEndNotifyOptions {
  readonly runsRoot: string;
  readonly runId: string;
  readonly env: NodeJS.ProcessEnv;
  /** The data of the report the supervisor just wrote, or null when it could not be written. */
  readonly data: ReportData | null;
  readonly events: { write(event: EventInput): unknown };
  readonly send?: SendOptions;
  readonly maxAttachmentBytes?: number;
}

export type RunEndNotify = { readonly status: "skipped"; readonly reason: string } | { readonly status: "sent" } | { readonly status: "failed"; readonly reason: string };

/**
 * After the supervisor writes the report: posts it to Discord when DISCORD_WEBHOOK_URL is set (otherwise
 * skipped with a reason to print, and no event). Logs `notify_sent channel=discord` or `notify_failed reason=...` (never the URL).
 * Never throws, so it can never change how the run ended or the process's exit status.
 */
export async function notifyAtRunEnd(options: RunEndNotifyOptions): Promise<RunEndNotify> {
  if (!options.env.DISCORD_WEBHOOK_URL?.trim()) return { status: "skipped", reason: "DISCORD_WEBHOOK_URL is not set; no Discord message" };
  const log = (type: string, detail: string): void => {
    try {
      options.events.write({ agent: "supervisor", task: null, type, detail });
    } catch {
      // Not even the log could be written: the run's outcome still does not depend on its notification.
    }
  };
  const failed = (reason: string): RunEndNotify => {
    log("notify_failed", `channel=discord reason=${reason}`);
    return { status: "failed", reason };
  };
  try {
    const webhook = validateWebhookUrl(options.env.DISCORD_WEBHOOK_URL);
    if (!webhook.ok) return failed(webhook.reason);
    if (!options.data) return failed("no report to send (report_failed)");
    const attachments = planAttachments(options.runsRoot, options.runId, true, options.maxAttachmentBytes);
    const payload = buildDiscordPayload(options.data, { env: options.env, attachments, reportUrl: options.env.REPORT_URL });
    const result = await sendDiscord(webhook.url, payload, readAttachments(attachments), options.send);
    if (!result.ok) return failed(result.reason);
    log("notify_sent", "channel=discord");
    return { status: "sent" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const firstLine = message.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "unknown error";
    return failed(publicRedactor(options.env)(firstLine).slice(0, 300));
  }
}
