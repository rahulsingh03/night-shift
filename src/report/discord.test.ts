import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DIFF_MARKER,
  FAKE_KEY,
  FAKE_PASSWORD,
  FOREIGN_PATH,
  makeReportedRun,
  MENTION_TEST,
  payloadOf,
  startFakeWebhook,
  WEBHOOK,
  type FakeWebhook,
} from "../testing/discordFixtures.js";
import {
  buildDiscordPayload,
  DISCORD_LIMITS,
  enforceLimits,
  escapeMarkdown,
  inlineCode,
  loadReportData,
  planAttachments,
  sendDiscord,
  totalEmbedText,
  truncate,
  validateWebhookUrl,
  type DiscordPayload,
} from "./discord.js";
import type { ReportData } from "./reportData.js";

let root: string;
let fake: FakeWebhook | null = null;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ns-discord-"));
});

afterEach(async () => {
  await fake?.close();
  fake = null;
  rmSync(root, { recursive: true, force: true });
});

function allStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(allStrings);
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(allStrings);
  return [];
}

function payloadFor(data: ReportData, env: NodeJS.ProcessEnv = {}): DiscordPayload {
  return buildDiscordPayload(data, { env, attachments: [] });
}

function checkLimits(payload: DiscordPayload): void {
  expect(payload.content.length).toBeLessThanOrEqual(DISCORD_LIMITS.content);
  expect(payload.embeds.length).toBeLessThanOrEqual(DISCORD_LIMITS.embeds);
  for (const embed of payload.embeds) {
    expect(embed.title.length).toBeLessThanOrEqual(DISCORD_LIMITS.title);
    expect((embed.description ?? "").length).toBeLessThanOrEqual(DISCORD_LIMITS.description);
    expect((embed.footer?.text ?? "").length).toBeLessThanOrEqual(DISCORD_LIMITS.footer);
    expect(embed.fields.length).toBeLessThanOrEqual(DISCORD_LIMITS.fields);
    for (const f of embed.fields) {
      expect(f.name.length).toBeGreaterThan(0);
      expect(f.name.length).toBeLessThanOrEqual(DISCORD_LIMITS.fieldName);
      expect(f.value.length).toBeGreaterThan(0);
      expect(f.value.length).toBeLessThanOrEqual(DISCORD_LIMITS.fieldValue);
    }
  }
  expect(totalEmbedText(payload.embeds)).toBeLessThanOrEqual(DISCORD_LIMITS.totalEmbedText);
}

describe("truncate", () => {
  it("cuts to the limit and ends cut text with …", () => {
    expect(truncate("abc", 3)).toBe("abc");
    expect(truncate("abcdef", 4)).toBe("abc…");
    expect(truncate("abcdef", 1)).toBe("…");
    expect(truncate("abcdef", 0)).toBe("");
    expect(truncate("a😀b", 3)).toBe("a…"); // never half a surrogate pair
    expect(truncate("y".repeat(100_000), 1024)).toHaveLength(1024);
  });
});

describe("escaping", () => {
  it("escapes Discord markdown and mentions in dynamic values", () => {
    expect(escapeMarkdown("@everyone <@123> `x` *b* _i_ ~s~ |sp| #c")).toBe("\\@everyone \\<\\@123\\> \\`x\\` \\*b\\* \\_i\\_ \\~s\\~ \\|sp\\| \\#c");
    expect(escapeMarkdown("two\n  lines")).toBe("two lines");
  });

  it("puts names in inline code that no backtick can close and no @ can mention through", () => {
    expect(inlineCode("a`b @everyone")).toBe("`aˋb @\u200beveryone`");
    expect(inlineCode("z".repeat(500), 20)).toHaveLength(20);
  });
});

describe("validateWebhookUrl", () => {
  it("accepts only Discord webhook URLs and never repeats the URL in its reason", () => {
    expect(validateWebhookUrl(WEBHOOK)).toEqual({ ok: true, url: WEBHOOK });
    expect(validateWebhookUrl("https://discordapp.com/api/webhooks/1/t")).toMatchObject({ ok: true });
    expect(validateWebhookUrl(undefined)).toEqual({ ok: false, reason: "DISCORD_WEBHOOK_URL is not set" });
    expect(validateWebhookUrl("  ")).toMatchObject({ ok: false });
    for (const bad of [
      // eslint-disable-next-line sonarjs/no-clear-text-protocols -- a plain-http URL the validator must refuse
      "http://discord.com/api/webhooks/1/t",
      "https://evil.example/api/webhooks/1/t",
      "https://discord.com.evil.example/api/webhooks/1/t",
      "https://discord.com/api/other/1/t",
      "https://discord.com:8443/api/webhooks/1/t",
      "https://hooks.slack.com/services/T/B/x",
    ]) {
      const check = validateWebhookUrl(bad);
      expect(check.ok).toBe(false);
      expect(JSON.stringify(check)).not.toContain("evil");
    }
  });
});

describe("buildDiscordPayload", () => {
  it("has the right shape: one content line, no mentions, three embeds with the report's own numbers", () => {
    const { data } = makeReportedRun(root);
    const payload = payloadFor(data);
    expect(payload.content).toBe("Night Shift finished a watch on drop2: run-20261222-160000");
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(payload.embeds.map((e) => e.title)).toEqual(["Night Shift · run-20261222-160000", "Needs you first", "Not so good"]);

    const [summary, needs, notSoGood] = payload.embeds as [DiscordPayload["embeds"][0], DiscordPayload["embeds"][0], DiscordPayload["embeds"][0]];
    const headline = data.headline.map((p) => ("t" in p && p.t) || ("fig" in p && p.fig) || "").join("");
    expect(summary.description).toBe(escapeMarkdown(headline));
    expect(summary.color).toBe(0xffb454); // something needs you
    const fields = Object.fromEntries(summary.fields.map((f) => [f.name, f.value]));
    expect(Object.keys(fields)).toEqual(["Watched", "Found", "Fixed", "Needs you", "Ghosts", "Regressions", "Crashes/restarts", "Model", "Spend", "Night Shift commit", "Target commit"]);
    expect(fields).toMatchObject({
      Watched: "6 h 0 m",
      Found: String(data.counts.found),
      Fixed: `${data.counts.fixed} (${data.counts.fixedWithoutCode} with no code change)`,
      Ghosts: String(data.counts.ghosts),
      "Crashes/restarts": "1 / 1",
      Model: "`openrouter:qwen/qwen4-35b-a3b`",
    });
    expect(fields["Needs you"]).toBe(`${data.counts.leftForYou} (+1 to check)`);
    expect(fields.Spend).toContain("spend unknown");
    expect(summary.fields.every((f) => f.inline)).toBe(true);
    expect(summary.url).toBeUndefined();

    expect(needs.fields).toHaveLength(data.needsYou.length);
    expect(needs.fields.every((f) => f.value.includes("\nNext: "))).toBe(true);
    expect(needs.fields.some((f) => f.name.endsWith(" · planted"))).toBe(true);

    const bad = Object.fromEntries(notSoGood.fields.map((f) => [f.name, f.value]));
    expect(Object.keys(bad)).toEqual(["How it ended", "Model errors", "Infrastructure failures", "Low-confidence fixes", "Spend", "Ignored by the verifier", "Planted flakes"]);
    expect(bad["Model errors"]).toContain("no final answer");
    expect(bad["Spend"]).toContain("spend unknown");
    expect(bad["Ignored by the verifier"]).toMatch(/^1 test/);
    expect(notSoGood.footer).toEqual({ text: "Planted tests under tests/Flaky are labelled" });
  });

  it("is green when nothing needs you, red when the run failed, and keeps the Not so good embed", () => {
    const quiet = payloadFor(makeReportedRun(join(root, "q"), "quiet").data);
    expect(quiet.embeds[0]!.color).toBe(0x7fd6a8);
    expect(quiet.embeds[1]!.description).toBe("Nothing needs you this morning.");
    expect(quiet.embeds[2]!.title).toBe("Not so good");
    expect(quiet.embeds[2]!.footer).toBeUndefined();

    const failed = payloadFor(makeReportedRun(join(root, "f"), "failed").data);
    expect(failed.embeds[0]!.color).toBe(0xff6b6b);
    expect(failed.embeds[2]!.fields[0]!.value).toContain("model_key_rejected");
  });

  it("links the title to REPORT_URL only when it is an http(s) URL", () => {
    const { data } = makeReportedRun(root);
    expect(buildDiscordPayload(data, { env: {}, attachments: [], reportUrl: "https://reports.example.com/run.html" }).embeds[0]!.url).toBe("https://reports.example.com/run.html");
    expect(buildDiscordPayload(data, { env: {}, attachments: [], reportUrl: "mailto:someone@example.com" }).embeds[0]!.url).toBeUndefined();
  });

  it("never mentions anyone: every @ is escaped or broken, even from a test named @everyone", () => {
    const { data } = makeReportedRun(root);
    expect(data.cases.some((c) => c.testId === MENTION_TEST)).toBe(true);
    const strings = allStrings(payloadFor(data));
    expect(strings.some((s) => s.includes("everyone"))).toBe(true);
    for (const s of strings) {
      for (let i = s.indexOf("@"); i !== -1; i = s.indexOf("@", i + 1)) {
        expect(s[i - 1] === "\\" || s[i + 1] === "\u200b").toBe(true);
      }
    }
  });

  it("public mode: no password, key, webhook, home or absolute path, DB host or diff body", () => {
    const { data, home, runsRoot } = makeReportedRun(root);
    const env = { DISCORD_WEBHOOK_URL: WEBHOOK };
    const text = JSON.stringify(payloadFor(data, env));
    for (const leak of [FAKE_PASSWORD, FAKE_KEY, "fake-webhook-token", "discord.com/api/webhooks", DIFF_MARKER, home, root, runsRoot, FOREIGN_PATH, "/Users/", "/private/", "127.0.0.1", "nightshift_test_fixer"]) {
      expect(text).not.toContain(leak);
    }
    expect(text).toContain("\\\\[path\\\\]"); // `\[path\]` once Discord markdown is escaped
  });

  it("enforces every Discord limit on absurdly long values", () => {
    const { data } = makeReportedRun(root);
    const huge = "x".repeat(20_000);
    const absurd: ReportData = {
      ...data,
      runId: huge,
      targetName: huge,
      model: huge,
      headline: [{ t: huge }, { fig: huge }],
      needsYou: Array.from({ length: 40 }, (_, i) => ({ ...data.needsYou[0]!, testId: `Tests\\A${i}Test::${huge}`, title: huge, reason: huge, nextStep: huge })),
      honest: { ...data.honest, spend: huge, spendKnown: false, runFailed: huge, modelErrors: Array.from({ length: 200 }, (_, i) => ({ label: `${huge}${i}`, count: i })) },
    };
    const payload = payloadFor(absurd);
    checkLimits(payload);
    expect(payload.content.endsWith("…")).toBe(true);
    expect(payload.embeds[0]!.description!.endsWith("…")).toBe(true);
  });

  it("enforceLimits also caps embeds and fields per embed", () => {
    const field = { name: "n".repeat(300), value: "v".repeat(2000), inline: true };
    const payload = enforceLimits({
      content: "c".repeat(5000),
      allowed_mentions: { parse: [] },
      embeds: Array.from({ length: 12 }, () => ({ title: "t".repeat(400), description: "d".repeat(5000), color: 0, fields: Array.from({ length: 40 }, () => ({ ...field })), footer: { text: "f".repeat(3000) } })),
    });
    expect(payload.embeds).toHaveLength(10);
    expect(payload.embeds[0]!.fields).toHaveLength(25);
    checkLimits(payload);
  });
});

describe("attachments", () => {
  it("attaches the HTML and Markdown reports under the size limit, and says why one is left out", () => {
    const { runsRoot, runId } = makeReportedRun(root);
    expect(planAttachments(runsRoot, runId, true).map((a) => [a.filename, a.include])).toEqual([
      ["morning-report.html", true],
      ["morning-report.md", true],
    ]);
    const tooBig = planAttachments(runsRoot, runId, true, 10);
    expect(tooBig.every((a) => !a.include)).toBe(true);
    expect(tooBig[0]!.note).toMatch(/^report\/index\.html not attached \(.* MB, over the .* MB limit\)$/);
    expect(planAttachments(runsRoot, runId, false)).toEqual([]);
    const payload = buildDiscordPayload(loadReportData(runsRoot, runId)!, { env: {}, attachments: tooBig });
    expect(payload.content).toContain("not attached");
  });

  it("reads the exact data the HTML report embeds", () => {
    const { runsRoot, runId, data } = makeReportedRun(root);
    expect(loadReportData(runsRoot, runId)).toEqual(JSON.parse(JSON.stringify(data)));
    expect(loadReportData(runsRoot, "run-missing")).toBeNull();
  });
});

describe("sendDiscord (local server, no network)", () => {
  const payload: DiscordPayload = { content: "hi", allowed_mentions: { parse: [] }, embeds: [] };

  function noSleep(log: number[] = []): (ms: number) => Promise<void> {
    return async (ms) => {
      log.push(ms);
    };
  }

  it("sends JSON without files and multipart/form-data with them", async () => {
    fake = await startFakeWebhook([{ status: 204 }]);
    expect(await sendDiscord(WEBHOOK, payload, [], { endpoint: fake.url })).toMatchObject({ ok: true, attempts: 1 });
    expect(fake.requests[0]!.headers["content-type"]).toBe("application/json");
    expect((await payloadOf(fake.requests[0]!)).json).toEqual(payload);

    const files = [{ filename: "morning-report.md", data: new TextEncoder().encode("# hi") }];
    expect(await sendDiscord(WEBHOOK, payload, files, { endpoint: fake.url })).toMatchObject({ ok: true });
    const multipart = await payloadOf(fake.requests[1]!);
    expect(String(fake.requests[1]!.headers["content-type"])).toMatch(/^multipart\/form-data/);
    expect(multipart.files).toEqual(["morning-report.md"]);
    expect(multipart.json).toMatchObject({ content: "hi", attachments: [{ id: 0, filename: "morning-report.md" }] });
  });

  it("on 429 waits retry_after (capped at 30 s) and retries up to 3 times", async () => {
    const waits: number[] = [];
    fake = await startFakeWebhook([{ status: 429, body: JSON.stringify({ retry_after: 0.25 }) }, { status: 429, body: "", headers: { "retry-after": "120" } }, { status: 204 }]);
    expect(await sendDiscord(WEBHOOK, payload, [], { endpoint: fake.url, sleep: noSleep(waits) })).toMatchObject({ ok: true, attempts: 3 });
    expect(waits).toEqual([250, 30_000]);

    await fake.close();
    fake = await startFakeWebhook([{ status: 429, body: JSON.stringify({ retry_after: 1 }) }]);
    const gaveUp = await sendDiscord(WEBHOOK, payload, [], { endpoint: fake.url, sleep: noSleep() });
    expect(gaveUp).toMatchObject({ ok: false, status: 429, attempts: 4 });
  });

  it("retries a 5xx twice, fails a 4xx and a redirect at once, and never puts the URL in the reason", async () => {
    fake = await startFakeWebhook([{ status: 502 }]);
    const waits: number[] = [];
    const server = await sendDiscord(WEBHOOK, payload, [], { endpoint: fake.url, sleep: noSleep(waits) });
    expect(server).toMatchObject({ ok: false, status: 502, attempts: 3, reason: "Discord answered HTTP 502" });
    expect(waits).toEqual([1000, 2000]);

    await fake.close();
    fake = await startFakeWebhook([{ status: 400, body: JSON.stringify({ message: `Invalid Form Body at ${WEBHOOK}` }) }]);
    const client = await sendDiscord(WEBHOOK, payload, [], { endpoint: fake.url, sleep: noSleep() });
    expect(client).toMatchObject({ ok: false, status: 400, attempts: 1 });
    expect(client.reason).not.toContain("fake-webhook-token");

    await fake.close();
    fake = await startFakeWebhook([{ status: 302, headers: { location: "https://elsewhere.example/" } }]);
    const redirect = await sendDiscord(WEBHOOK, payload, [], { endpoint: fake.url, sleep: noSleep() });
    expect(redirect).toMatchObject({ ok: false, status: 302, attempts: 1, reason: "Discord answered with a redirect (HTTP 302); not followed" });
    expect(fake.requests).toHaveLength(1);
  });

  it("times out a request that never answers", async () => {
    fake = await startFakeWebhook([{ status: 200, hang: true }]);
    const result = await sendDiscord(WEBHOOK, payload, [], { endpoint: fake.url, sleep: noSleep(), timeoutMs: 100 });
    expect(result).toMatchObject({ ok: false, status: null, attempts: 3, reason: "the request timed out" });
  });
});
