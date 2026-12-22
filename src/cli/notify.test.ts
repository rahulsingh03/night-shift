import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeReportedRun, payloadOf, startFakeWebhook, WEBHOOK, type FakeWebhook, type ReportedRun } from "../testing/discordFixtures.js";
import { main, parseNotifyArgs } from "./notify.js";

let root: string;
let run: ReportedRun;
let fake: FakeWebhook;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "ns-notify-cli-"));
  run = makeReportedRun(root);
  fake = await startFakeWebhook([{ status: 204 }]);
});

afterEach(async () => {
  await fake.close();
  rmSync(root, { recursive: true, force: true });
});

async function notify(argv: readonly string[], env: NodeJS.ProcessEnv, maxAttachmentBytes?: number): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await main([...argv, "--runs-root", run.runsRoot], env, {
    log: (line) => lines.push(line),
    send: { endpoint: fake.url, sleep: async () => undefined },
    ...(maxAttachmentBytes === undefined ? {} : { maxAttachmentBytes }),
  });
  return { code, out: lines.join("\n") };
}

describe("parseNotifyArgs", () => {
  it("reads the run id and flags", () => {
    expect(parseNotifyArgs(["run-1", "--discord", "--dry-run", "--no-attach"])).toEqual({ runId: "run-1", discord: true, dryRun: true, attach: false, runsRoot: null });
    expect(parseNotifyArgs([])).toEqual({ runId: null, discord: false, dryRun: false, attach: true, runsRoot: null });
    expect(parseNotifyArgs(["--loud"])).toBe("Unknown option --loud.");
  });
});

describe("nightshift:notify", () => {
  it("posts the newest run's report with both files attached", async () => {
    const { code, out } = await notify(["--discord"], { DISCORD_WEBHOOK_URL: WEBHOOK });
    expect(code).toBe(0);
    expect(out).toBe(`Morning report for ${run.runId} posted to Discord.`);
    expect(fake.requests).toHaveLength(1);
    const { json, files } = await payloadOf(fake.requests[0]!);
    expect(files).toEqual(["morning-report.html", "morning-report.md"]);
    expect(json).toMatchObject({ allowed_mentions: { parse: [] }, attachments: [{ id: 0, filename: "morning-report.html" }, { id: 1, filename: "morning-report.md" }] });
  });

  it("--no-attach sends plain JSON; files over the limit are skipped and the message says so", async () => {
    await notify([run.runId, "--no-attach"], { DISCORD_WEBHOOK_URL: WEBHOOK });
    expect(fake.requests[0]!.headers["content-type"]).toBe("application/json");

    await notify([run.runId], { DISCORD_WEBHOOK_URL: WEBHOOK }, 10);
    const { json, files } = await payloadOf(fake.requests[1]!);
    expect(files).toEqual([]);
    expect(String(json.content)).toContain("not attached");
  });

  it("--dry-run prints the exact payload with the URL as <redacted> and sends nothing", async () => {
    const { code, out } = await notify([run.runId, "--dry-run"], { DISCORD_WEBHOOK_URL: WEBHOOK });
    expect(code).toBe(0);
    expect(fake.requests).toEqual([]);
    expect(out).toContain('"webhook": "<redacted>"');
    expect(out).toContain('"allowed_mentions"');
    expect(out).toContain("Dry run: nothing was sent.");
    expect(out).not.toContain("fake-webhook-token");
    expect(out).not.toContain("discord.com/api/webhooks");
  });

  it("explicit command: a missing or non-Discord URL is a clear message and exit 1, never echoing the URL", async () => {
    const missing = await notify([run.runId], {});
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("DISCORD_WEBHOOK_URL is not set");

    const foreign = await notify([run.runId], { DISCORD_WEBHOOK_URL: "https://evil.example/api/webhooks/1/x" });
    expect(foreign.code).toBe(1);
    expect(foreign.out).toContain("not a Discord webhook URL");
    expect(foreign.out).not.toContain("evil.example");
    expect(fake.requests).toEqual([]);
  });

  it("a Discord failure is exit 1 with a short reason; a run without a report says how to make one", async () => {
    await fake.close();
    fake = await startFakeWebhook([{ status: 401, body: JSON.stringify({ message: "Invalid Webhook Token" }) }]);
    const failed = await notify([run.runId], { DISCORD_WEBHOOK_URL: WEBHOOK });
    expect(failed).toEqual({ code: 1, out: "Discord message not sent: Discord answered HTTP 401: Invalid Webhook Token." });

    const none = await notify(["run-missing"], { DISCORD_WEBHOOK_URL: WEBHOOK });
    expect(none.code).toBe(1);
    expect(none.out).toContain("npm run nightshift:report -- run-missing");
  });
});
