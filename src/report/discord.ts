import { existsSync, readFileSync, statSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { duration, shortTestName } from "./format.js";
import { reportIndexPath } from "./latestReport.js";
import { makeRedactor, redactDeep } from "./redact.js";
import type { CountLine, NeedsYouItem, Part, ReportData } from "./reportData.js";

/**
 * The morning report as one Discord webhook message. Built only from the report's own data (the JSON
 * embedded in report/index.html), so its numbers cannot differ from the HTML. Public-mode redaction:
 * no diffs, no paths, no user or host names, no DB or key strings, never the webhook URL.
 */

export const DISCORD_LIMITS = {
  content: 2000,
  title: 256,
  description: 4096,
  fieldName: 256,
  fieldValue: 1024,
  footer: 2048,
  fields: 25,
  embeds: 10,
  totalEmbedText: 6000,
} as const;
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const WEBHOOK_PREFIXES = ["https://discord.com/api/webhooks/", "https://discordapp.com/api/webhooks/"] as const;
const WEBHOOK_HOSTS = new Set(["discord.com", "discordapp.com"]);
const COLORS = { green: 0x7fd6a8, amber: 0xffb454, red: 0xff6b6b } as const;
const ELLIPSIS = "…";

export interface DiscordField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbed {
  title: string;
  url?: string;
  description?: string;
  color: number;
  fields: DiscordField[];
  footer?: { text: string };
}

export interface DiscordPayload {
  content: string;
  allowed_mentions: { parse: string[] };
  embeds: DiscordEmbed[];
}

// ---------- text helpers ----------

/** Cuts `text` to at most `max` characters, ending cut text with "…" (never splitting a surrogate pair). */
export function truncate(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  if (max === 1) return ELLIPSIS;
  let end = max - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end) + ELLIPSIS;
}

/** Escapes Discord markdown and mentions in a dynamic value; newlines become spaces (one-line values). */
export function escapeMarkdown(text: string): string {
  const oneLine = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(" ");
  return oneLine.replace(/[\\`*_~|@#<>[\]]/g, (ch) => `\\${ch}`);
}

/** Inline code for test names, models and hashes: no backtick can close it, no `@` can mention anyone. */
export function inlineCode(text: string, max: number = DISCORD_LIMITS.fieldName): string {
  const inner = text.replace(/\s+/g, " ").replace(/`/g, "ˋ").replace(/@/g, "@\u200b");
  return "`" + (truncate(inner, Math.max(1, max - 2)) || " ") + "`";
}

function partText(part: Part): string {
  if ("t" in part) return part.t;
  if ("test" in part) return part.test;
  if ("fig" in part) return part.fig;
  return part.mono;
}

/** The redactor for anything sent off the machine. */
export function publicRedactor(env: NodeJS.ProcessEnv): (text: string) => string {
  const extra: string[] = [];
  try {
    extra.push(userInfo().username);
  } catch {
    // no user name to hide
  }
  extra.push(hostname(), hostname().replace(/\.local$/, ""));
  return makeRedactor({ env, repoRoots: [], extraSecrets: extra, publicMode: true });
}

// ---------- reading the report's data ----------

const DATA_START = '<script type="application/json" id="report-data">';

/** The JSON report/index.html embeds (the exact data its page shows), or null when there is no readable report. */
export function readReportDataFromHtml(html: string): ReportData | null {
  const start = html.indexOf(DATA_START);
  if (start === -1) return null;
  const end = html.indexOf("</script>", start);
  if (end === -1) return null;
  try {
    const data = JSON.parse(html.slice(start + DATA_START.length, end)) as ReportData;
    return typeof data.schema === "number" && typeof data.runId === "string" ? data : null;
  } catch {
    return null;
  }
}

export function loadReportData(runsRoot: string, runId: string): ReportData | null {
  const path = reportIndexPath(runsRoot, runId);
  if (!existsSync(path)) return null;
  return readReportDataFromHtml(readFileSync(path, "utf8"));
}

// ---------- attachments ----------

export interface AttachmentPlan {
  readonly filename: string;
  readonly path: string;
  readonly bytes: number | null;
  readonly include: boolean;
  /** Why it is left out, said in the message. */
  readonly note: string | null;
}

function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** report/index.html and morning-report.md, each only when it exists and is under the size limit. */
export function planAttachments(runsRoot: string, runId: string, attach: boolean, maxBytes: number = MAX_ATTACHMENT_BYTES): AttachmentPlan[] {
  if (!attach) return [];
  const files = [
    { filename: "morning-report.html", path: reportIndexPath(runsRoot, runId), shown: "report/index.html" },
    { filename: "morning-report.md", path: join(runsRoot, runId, "morning-report.md"), shown: "morning-report.md" },
  ];
  return files.map((file) => {
    if (!existsSync(file.path)) return { filename: file.filename, path: file.path, bytes: null, include: false, note: `${file.shown} not found` };
    const bytes = statSync(file.path).size;
    if (bytes >= maxBytes) return { filename: file.filename, path: file.path, bytes, include: false, note: `${file.shown} not attached (${megabytes(bytes)}, over the ${megabytes(maxBytes)} limit)` };
    return { filename: file.filename, path: file.path, bytes, include: true, note: null };
  });
}

// ---------- the message ----------

function field(name: string, value: string, inline = true): DiscordField {
  return { name: truncate(name, DISCORD_LIMITS.fieldName), value: truncate(value || "—", DISCORD_LIMITS.fieldValue), inline };
}

function short(hash: string | null): string {
  return hash ? inlineCode(hash.slice(0, 12)) : "not recorded";
}

/** The "Needs you" candidates, counted exactly as the HTML report counts them. */
function needsCandidates(data: ReportData): number {
  return data.cases.filter((c) => c.group === "needs" || c.fixKind === "no code change").length;
}

function colorOf(data: ReportData): number {
  if (data.honest.runFailed) return COLORS.red;
  return data.needsYou.length > 0 ? COLORS.amber : COLORS.green;
}

function testLabel(testId: string, planted: boolean, max: number): string {
  const suffix = planted ? " · planted" : "";
  return inlineCode(shortTestName(testId), max - suffix.length) + suffix;
}

function summaryEmbed(data: ReportData, reportUrl: string | null): DiscordEmbed {
  const c = data.counts;
  const workers = Object.values(data.honest.workers);
  const crashes = workers.reduce((sum, w) => sum + w.crashes, 0);
  const restarts = workers.reduce((sum, w) => sum + w.restarts, 0);
  const held = data.cases.reduce((sum, x) => sum + x.regressionChecks.held, 0);
  const checks = data.cases.reduce((sum, x) => sum + x.regressionChecks.total, 0);
  const extraNeeds = needsCandidates(data) - c.leftForYou;
  let watched = "not recorded";
  if (data.activeSeconds !== null) watched = duration(data.activeSeconds) + (data.finished ? "" : " so far");
  let model = "not recorded";
  if (data.fakeModel) model = "fake model (no calls)";
  else if (data.model) model = inlineCode(data.model);
  const fields = [
    field("Watched", watched),
    field("Found", String(c.found)),
    field("Fixed", c.fixedWithoutCode > 0 ? `${c.fixed} (${c.fixedWithoutCode} with no code change)` : String(c.fixed)),
    field("Needs you", extraNeeds > 0 ? `${c.leftForYou} (+${extraNeeds} to check)` : String(c.leftForYou)),
    field("Ghosts", String(c.ghosts)),
    field("Regressions", checks === 0 ? `${data.honest.regressions.length} (no re-checks)` : `${data.honest.regressions.length} (${held}/${checks} re-checks held)`),
    field("Crashes/restarts", `${crashes} / ${restarts}`),
    field("Model", model),
    field("Spend", escapeMarkdown(data.honest.spend)),
    field("Night Shift commit", short(data.nightShiftCommit)),
    field("Target commit", short(data.baseCommit)),
  ];
  const headline = escapeMarkdown(data.headline.map(partText).join(""));
  return {
    title: truncate(`Night Shift · ${data.runId}`, DISCORD_LIMITS.title),
    ...(reportUrl ? { url: reportUrl } : {}),
    description: truncate(headline, DISCORD_LIMITS.description),
    color: colorOf(data),
    fields,
  };
}

function needValue(item: NeedsYouItem): string {
  const reason = truncate(escapeMarkdown(`${item.title}: ${item.reason}`), 700);
  const next = truncate(escapeMarkdown(item.nextStep), 300);
  return truncate(`${reason}\nNext: ${next}`, DISCORD_LIMITS.fieldValue);
}

function needsEmbed(data: ReportData): DiscordEmbed {
  const shown = data.needsYou.slice(0, 5);
  const fields = shown.map((item) => field(testLabel(item.testId, item.planted, DISCORD_LIMITS.fieldName), needValue(item), false));
  const more = needsCandidates(data) - shown.length;
  if (more > 0) fields.push(field("More", `+${more} more in the report`, false));
  return {
    title: "Needs you first",
    ...(shown.length === 0 ? { description: "Nothing needs you this morning." } : {}),
    color: colorOf(data),
    fields,
  };
}

function countLines(lines: readonly CountLine[]): string {
  if (lines.length === 0) return "None recorded.";
  return lines.map((line) => `${escapeMarkdown(line.label)}: ${line.count}`).join("\n");
}

function endedText(data: ReportData): string {
  const h = data.honest;
  if (h.runFailed) return `The run failed: ${inlineCode(h.runFailed, 900)}`;
  if (h.stopReason) return `Stopped: ${inlineCode(h.stopReason, 900)}`;
  return "No stop recorded (still running when copied, or killed).";
}

function plantedText(data: ReportData): string {
  const planted = data.honest.planted;
  if (planted.length === 0) return "No planted test appeared tonight.";
  const fixed = planted.filter((p) => p.verdict === "fixed").length;
  return `${planted.length} planted test(s) under tests/Flaky appeared (${fixed} fixed). They prove the hunt works; they are not real bugs.`;
}

function notSoGoodEmbed(data: ReportData): DiscordEmbed {
  const h = data.honest;
  const low = h.lowConfidence.length === 0 ? "None." : `${h.lowConfidence.length}: ` + h.lowConfidence.map((l) => testLabel(l.testId, data.cases.find((x) => x.id === l.caseId)?.planted ?? false, 120)).join(", ");
  const partial = h.ignoredPartial ? " (partial count: the verifier logs at most 5 names per check)" : "";
  const ignored = h.ignoredByVerifier.length === 0 ? "None." : `${h.ignoredByVerifier.length} test(s) with a failure history of their own${partial}.`;
  return {
    title: "Not so good",
    color: colorOf(data),
    fields: [
      field("How it ended", endedText(data), false),
      field("Model errors", countLines(h.modelErrors), false),
      field("Infrastructure failures", countLines(h.infrastructure), false),
      field("Low-confidence fixes", low, false),
      field("Spend", h.spendKnown ? "Tracked." : escapeMarkdown(h.spend), false),
      field("Ignored by the verifier", ignored, false),
      field("Planted flakes", plantedText(data), false),
    ],
    ...(data.hasPlanted ? { footer: { text: "Planted tests under tests/Flaky are labelled" } } : {}),
  };
}

type TextRef = { get: () => string; set: (value: string) => void };

/** Every piece of embed text Discord counts towards its 6000-character total. */
function textRefs(embeds: DiscordEmbed[]): TextRef[] {
  const refs: TextRef[] = [];
  for (const embed of embeds) {
    refs.push({ get: () => embed.title, set: (v) => (embed.title = v) });
    if (embed.description !== undefined) refs.push({ get: () => embed.description ?? "", set: (v) => (embed.description = v) });
    if (embed.footer) {
      const footer = embed.footer;
      refs.push({ get: () => footer.text, set: (v) => (footer.text = v) });
    }
    for (const f of embed.fields) {
      refs.push({ get: () => f.name, set: (v) => (f.name = v) });
      refs.push({ get: () => f.value, set: (v) => (f.value = v) });
    }
  }
  return refs;
}

export function totalEmbedText(embeds: readonly DiscordEmbed[]): number {
  return textRefs(embeds as DiscordEmbed[]).reduce((sum, ref) => sum + ref.get().length, 0);
}

/** Enforces every per-message limit, shortening the longest texts first until the 6000-character total fits. */
export function enforceLimits(payload: DiscordPayload): DiscordPayload {
  payload.content = truncate(payload.content, DISCORD_LIMITS.content);
  payload.embeds = payload.embeds.slice(0, DISCORD_LIMITS.embeds);
  for (const embed of payload.embeds) {
    embed.title = truncate(embed.title, DISCORD_LIMITS.title);
    if (embed.description !== undefined) embed.description = truncate(embed.description, DISCORD_LIMITS.description);
    if (embed.footer) embed.footer.text = truncate(embed.footer.text, DISCORD_LIMITS.footer);
    embed.fields = embed.fields.slice(0, DISCORD_LIMITS.fields).map((f) => ({ ...f, name: truncate(f.name, DISCORD_LIMITS.fieldName), value: truncate(f.value, DISCORD_LIMITS.fieldValue) }));
  }
  const refs = textRefs(payload.embeds);
  let total = refs.reduce((sum, ref) => sum + ref.get().length, 0);
  while (total > DISCORD_LIMITS.totalEmbedText) {
    const longest = refs.reduce((a, b) => (b.get().length > a.get().length ? b : a));
    const before = longest.get().length;
    if (before <= 1) break;
    longest.set(truncate(longest.get(), Math.max(1, before - (total - DISCORD_LIMITS.totalEmbedText))));
    total -= before - longest.get().length;
  }
  return payload;
}

export interface PrepareOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly attachments: readonly AttachmentPlan[];
  /** REPORT_URL: when it is an http(s) URL, the first embed's title links to it. */
  readonly reportUrl?: string | undefined;
}

function validReportUrl(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/** The whole message, built from the report data after public-mode redaction. */
export function buildDiscordPayload(data: ReportData, options: PrepareOptions): DiscordPayload {
  const safe = redactDeep(data, publicRedactor(options.env));
  const verb = safe.finished ? "finished a watch on" : "has been watching (run still going when copied)";
  const notes = options.attachments.filter((a) => a.note).map((a) => a.note);
  const noteText = notes.length > 0 ? " (" + escapeMarkdown(notes.join("; ")) + ")" : "";
  const content = `Night Shift ${verb} ${escapeMarkdown(safe.targetName)}: ${escapeMarkdown(safe.runId)}${noteText}`;
  return enforceLimits({
    content,
    allowed_mentions: { parse: [] },
    embeds: [summaryEmbed(safe, validReportUrl(options.reportUrl)), needsEmbed(safe), notSoGoodEmbed(safe)],
  });
}

// ---------- sending ----------

export type WebhookCheck = { readonly ok: true; readonly url: string } | { readonly ok: false; readonly reason: string };

/** Only real Discord webhook URLs are accepted. The reason never repeats the URL. */
export function validateWebhookUrl(raw: string | undefined): WebhookCheck {
  const value = raw?.trim();
  if (!value) return { ok: false, reason: "DISCORD_WEBHOOK_URL is not set" };
  const refused: WebhookCheck = { ok: false, reason: `DISCORD_WEBHOOK_URL is not a Discord webhook URL (it must start with ${WEBHOOK_PREFIXES[0]}); nothing was sent` };
  if (!WEBHOOK_PREFIXES.some((prefix) => value.startsWith(prefix))) return refused;
  try {
    const url = new URL(value);
    if (!WEBHOOK_HOSTS.has(url.hostname) || url.username || url.password || url.port) return refused;
  } catch {
    return refused;
  }
  return { ok: true, url: value };
}

export interface OutgoingFile {
  readonly filename: string;
  readonly data: Uint8Array;
}

export function readAttachments(plans: readonly AttachmentPlan[]): OutgoingFile[] {
  return plans.filter((p) => p.include).map((p) => ({ filename: p.filename, data: new Uint8Array(readFileSync(p.path)) }));
}

export interface SendOptions {
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
  /** Tests only: where to send instead of the (validated) webhook URL, e.g. a local server. */
  readonly endpoint?: string;
}

export interface SendResult {
  readonly ok: boolean;
  readonly status: number | null;
  readonly attempts: number;
  /** Short and safe to log: never the URL. */
  readonly reason: string;
}

const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_SERVER_RETRIES = 2;
const RETRY_AFTER_CAP_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 15_000;

function body(payload: DiscordPayload, files: readonly OutgoingFile[]): { body: string | FormData; headers: Record<string, string> } {
  if (files.length === 0) return { body: JSON.stringify(payload), headers: { "content-type": "application/json" } };
  const form = new FormData();
  form.append("payload_json", JSON.stringify({ ...payload, attachments: files.map((file, id) => ({ id, filename: file.filename })) }));
  files.forEach((file, id) => form.append(`files[${id}]`, new Blob([file.data as Uint8Array<ArrayBuffer>]), file.filename));
  return { body: form, headers: {} };
}

async function retryAfterMs(response: Response): Promise<number> {
  let seconds = Number.NaN;
  try {
    const parsed = (await response.json()) as { retry_after?: unknown };
    if (typeof parsed.retry_after === "number") seconds = parsed.retry_after;
  } catch {
    // no JSON body
  }
  if (Number.isNaN(seconds)) seconds = Number(response.headers.get("retry-after") ?? "1");
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 1;
  return Math.min(RETRY_AFTER_CAP_MS, Math.ceil(seconds * 1000));
}

async function discordMessage(response: Response): Promise<string> {
  try {
    const parsed = (await response.json()) as { message?: unknown };
    return typeof parsed.message === "string" ? `: ${truncate(parsed.message.replace(/https?:\/\/\S+/g, "[url]"), 120)}` : "";
  } catch {
    return "";
  }
}

function networkReason(error: unknown): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "the request timed out";
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  let code = error instanceof Error ? error.name : "error";
  if (typeof cause?.code === "string") code = cause.code;
  return `could not reach Discord (${code})`;
}

/**
 * One POST to the webhook. HTTP 429: waits retry_after (at most 30 s), up to 3 retries. 5xx or a network
 * error: 2 retries with backoff. Any other 4xx, or a redirect (never followed): fails at once.
 */
export async function sendDiscord(webhookUrl: string, payload: DiscordPayload, files: readonly OutgoingFile[], options: SendOptions = {}): Promise<SendResult> {
  const fetchImpl = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const target = options.endpoint ?? webhookUrl;
  let rateRetries = 0;
  let serverRetries = 0;
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const request = body(payload, files);
    let response: Response;
    try {
      response = await fetchImpl(target, { method: "POST", body: request.body, headers: request.headers, redirect: "manual", signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS) });
    } catch (error) {
      if (serverRetries < MAX_SERVER_RETRIES) {
        serverRetries += 1;
        await sleep(1000 * 2 ** (serverRetries - 1));
        continue;
      }
      return { ok: false, status: null, attempts, reason: networkReason(error) };
    }
    const status = response.status;
    if (status >= 200 && status < 300) {
      await response.body?.cancel();
      return { ok: true, status, attempts, reason: "sent" };
    }
    if (status === 429 && rateRetries < MAX_RATE_LIMIT_RETRIES) {
      rateRetries += 1;
      await sleep(await retryAfterMs(response));
      continue;
    }
    if (status >= 500 && serverRetries < MAX_SERVER_RETRIES) {
      await response.body?.cancel();
      serverRetries += 1;
      await sleep(1000 * 2 ** (serverRetries - 1));
      continue;
    }
    if (status >= 300 && status < 400) {
      await response.body?.cancel();
      return { ok: false, status, attempts, reason: `Discord answered with a redirect (HTTP ${status}); not followed` };
    }
    return { ok: false, status, attempts, reason: `Discord answered HTTP ${status}${await discordMessage(response)}` };
  }
}
