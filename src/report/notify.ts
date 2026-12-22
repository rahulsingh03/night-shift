import { shortTestName } from "./format.js";
import type { Part, ReportData } from "./reportData.js";

const DISCORD_LIMIT = 1900;

function partText(part: Part): string {
  if ("t" in part) return part.t;
  if ("test" in part) return part.test;
  if ("fig" in part) return part.fig;
  return part.mono;
}

function plainHeadline(parts: readonly Part[]): string {
  return parts.map(partText).join("");
}

/** The short chat summary: headline, counts, top 3 actions. Built from already-redacted report data. */
export function buildNotifySummary(data: ReportData, reportPath: string): string {
  const c = data.counts;
  const noCode = c.fixedWithoutCode > 0 ? ` (${c.fixedWithoutCode} with no code change)` : "";
  const lines = [
    `Night Shift · ${data.runId}`,
    plainHeadline(data.headline),
    `Found ${c.found} · fixed ${c.fixed}${noCode} · left for you ${c.leftForYou} · ghosts ${c.ghosts} · broken ${c.broken} · ${data.honest.spend}`,
  ];
  const top = data.needsYou.slice(0, 3);
  if (top.length > 0) {
    lines.push("Needs you first:");
    top.forEach((item, i) => lines.push(`${i + 1}. ${shortTestName(item.testId)}${item.planted ? " (planted)" : ""}: ${item.title}. ${item.nextStep}`));
  } else {
    lines.push("Nothing needs you this morning.");
  }
  lines.push(`Report: ${reportPath}`);
  const text = lines.join("\n");
  return text.length > DISCORD_LIMIT ? `${text.slice(0, DISCORD_LIMIT - 1)}…` : text;
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number }>;

export interface NotifyResult {
  readonly service: "Discord" | "Slack";
  readonly ok: boolean;
  /** Safe to print: never contains the webhook URL. */
  readonly message: string;
}

/**
 * Posts the summary to DISCORD_WEBHOOK_URL and/or SLACK_WEBHOOK_URL. The URLs are secrets: they are
 * never printed or returned, and a failure reports only the service and the HTTP status.
 */
export async function postNotifications(env: NodeJS.ProcessEnv, summary: string, fetchImpl: FetchLike): Promise<NotifyResult[]> {
  const targets: { service: NotifyResult["service"]; url: string | undefined; body: Record<string, string> }[] = [
    { service: "Discord", url: env.DISCORD_WEBHOOK_URL?.trim(), body: { content: summary } },
    { service: "Slack", url: env.SLACK_WEBHOOK_URL?.trim(), body: { text: summary } },
  ];
  const results: NotifyResult[] = [];
  for (const target of targets) {
    if (!target.url) continue;
    if (!/^https:\/\//i.test(target.url)) {
      results.push({ service: target.service, ok: false, message: `${target.service}: the webhook setting is not an https URL; nothing was sent.` });
      continue;
    }
    try {
      const response = await fetchImpl(target.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(target.body) });
      results.push({ service: target.service, ok: response.ok, message: response.ok ? `${target.service}: summary posted.` : `${target.service}: the webhook answered HTTP ${response.status}; nothing was posted.` });
    } catch (error) {
      const name = error instanceof Error ? error.name : "error";
      results.push({ service: target.service, ok: false, message: `${target.service}: could not reach the webhook (${name}).` });
    }
  }
  return results;
}
