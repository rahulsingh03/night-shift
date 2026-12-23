import { describe, expect, it } from "vitest";
import { parseReportArgs } from "../cli/report.js";
import { buildNotifySummary, postNotifications, type FetchLike } from "./notify.js";
import type { ReportData } from "./reportData.js";

const HOOK = "https://discord.com/api/webhooks/9/secret-token";

function data(): ReportData {
  return {
    runId: "run-1",
    headline: [{ t: "While you slept, Night Shift watched " }, { fig: "drop2" }, { t: " for " }, { fig: "6 h 0 m" }, { t: "." }],
    counts: { found: 3, fixed: 1, fixedWithoutCode: 0, leftForYou: 2, waiting: 0, ghosts: 1, broken: 0 },
    honest: { spend: "spent $0.42 of $3.00" },
    needsYou: [1, 2, 3, 4].map((n) => ({ caseId: `case-${n}`, testId: `Tests\\Feature\\T${n}Test::it ${n}`, planted: n === 2, title: "Gave up after 3 attempts", reason: "r", nextStep: "Look.", command: null })),
  } as unknown as ReportData;
}

describe("buildNotifySummary", () => {
  it("has the headline, the counts and only the top 3 actions", () => {
    const text = buildNotifySummary(data(), "runs/run-1/report/index.html");
    expect(text).toContain("While you slept, Night Shift watched drop2 for 6 h 0 m.");
    expect(text).toContain("Found 3 · fixed 1 · left for you 2 · ghosts 1 · broken 0 · spent $0.42 of $3.00");
    expect(text).toContain("2. T2Test::it 2 (planted)");
    expect(text).not.toContain("T4Test");
  });
});

describe("postNotifications", () => {
  it("posts the plain summary to Slack only (Discord has its own message) and never echoes the URL", async () => {
    const calls: { url: string; body: string }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, body: init.body });
      return { ok: false, status: 500 };
    };
    const results = await postNotifications({ DISCORD_WEBHOOK_URL: HOOK, SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/x-secret-token" }, "hello", fetchImpl);
    expect(calls.map((c) => JSON.parse(c.body) as unknown)).toEqual([{ text: "hello" }]);
    expect(results.map((r) => r.message)).toEqual(["Slack: the webhook answered HTTP 500; nothing was posted."]);
    expect(JSON.stringify(results)).not.toContain("secret-token");
  });

  it("sends nothing without a webhook, or to a non-https one, and hides network errors' details", async () => {
    const fetchImpl: FetchLike = async () => {
      throw new TypeError(`fetch failed for ${HOOK}`);
    };
    expect(await postNotifications({}, "x", fetchImpl)).toEqual([]);
    expect(await postNotifications({ SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/x" }, "x", fetchImpl)).toEqual([{ service: "Slack", ok: false, message: "Slack: could not reach the webhook (TypeError)." }]);
    const results = await postNotifications({ DISCORD_WEBHOOK_URL: HOOK, SLACK_WEBHOOK_URL: "not-a-url" }, "x", fetchImpl);
    expect(results.map((r) => r.message)).toEqual(["Slack: the webhook setting is not an https URL; nothing was sent."]);
  });
});

describe("parseReportArgs", () => {
  it("reads the run id and options, and names what is wrong", () => {
    expect(parseReportArgs(["run-1", "--notify", "--out", "/reports/x"])).toEqual({ runId: "run-1", notify: true, open: false, serve: false, port: null, outDir: "/reports/x", runsRoot: null });
    expect(parseReportArgs(["--open"])).toEqual({ runId: null, notify: false, open: true, serve: false, port: null, outDir: null, runsRoot: null });
    expect(parseReportArgs(["run-1", "--out"])).toBe("--out needs a folder.");
    expect(parseReportArgs(["run-1", "--loud"])).toBe("Unknown option --loud.");
    expect(parseReportArgs(["a", "b"])).toBe("Unexpected argument b.");
  });
});
