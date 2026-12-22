import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../events/EventLog.js";
import { readEventLines } from "../events/readEvents.js";
import { makeReportedRun, startFakeWebhook, WEBHOOK, type FakeWebhook, type ReportedRun } from "../testing/discordFixtures.js";
import { notifyAtRunEnd } from "./runEndNotify.js";

let root: string;
let run: ReportedRun;
let fake: FakeWebhook | null = null;
let savedExitCode: typeof process.exitCode;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ns-runend-notify-"));
  run = makeReportedRun(root);
  savedExitCode = process.exitCode;
});

afterEach(async () => {
  process.exitCode = savedExitCode;
  await fake?.close();
  fake = null;
  rmSync(root, { recursive: true, force: true });
});

function events(): ReturnType<typeof readEventLines> {
  return readEventLines(join(run.runsRoot, run.runId, "events.jsonl")).filter((e) => e.type.startsWith("notify_"));
}

function options(env: NodeJS.ProcessEnv, endpoint?: string): Parameters<typeof notifyAtRunEnd>[0] {
  return {
    runsRoot: run.runsRoot,
    runId: run.runId,
    env,
    data: run.data,
    events: EventLog.forRun(run.runId, "supervisor", { runsRoot: run.runsRoot }),
    send: { sleep: async () => undefined, ...(endpoint ? { endpoint } : {}) },
  };
}

describe("notifyAtRunEnd", () => {
  it("is skipped, with a clear reason and no event, when DISCORD_WEBHOOK_URL is not set", async () => {
    expect(await notifyAtRunEnd(options({}))).toEqual({ status: "skipped", reason: "DISCORD_WEBHOOK_URL is not set; no Discord message" });
    expect(events()).toEqual([]);
  });

  it("logs notify_sent channel=discord after posting the report with its two files", async () => {
    fake = await startFakeWebhook([{ status: 204 }]);
    expect(await notifyAtRunEnd(options({ DISCORD_WEBHOOK_URL: WEBHOOK }, fake.url))).toEqual({ status: "sent" });
    expect(events().map((e) => `${e.type} ${e.detail}`)).toEqual(["notify_sent channel=discord"]);
    expect(String(fake.requests[0]!.headers["content-type"])).toMatch(/^multipart\/form-data/);
    expect(readFileSync(join(run.runsRoot, "night-shift.log"), "utf8")).toContain(`run=${run.runId} notify_sent channel=discord`);
  });

  it.each([undefined, 0, 1])("a failed send only logs notify_failed (no URL) and leaves the exit code (%s) unchanged", async (code) => {
    process.exitCode = code;
    fake = await startFakeWebhook([{ status: 500 }]);
    const result = await notifyAtRunEnd(options({ DISCORD_WEBHOOK_URL: WEBHOOK }, fake.url));
    expect(result).toEqual({ status: "failed", reason: "Discord answered HTTP 500" });
    expect(process.exitCode).toBe(code);
    const logged = events();
    expect(logged.map((e) => e.type)).toEqual(["notify_failed"]);
    expect(logged[0]!.detail).toBe("channel=discord reason=Discord answered HTTP 500");
    // (The fixture's own worker_crashed event plants the URL; only what notify wrote is checked.)
    const written = JSON.stringify(logged) + readFileSync(join(run.runsRoot, "night-shift.log"), "utf8");
    expect(written).toContain("notify_failed");
    expect(written).not.toContain("fake-webhook-token");
    expect(written).not.toContain(fake.url);
  });

  it("refuses a non-Discord URL, and a run with no report, as notify_failed without sending", async () => {
    const refused = await notifyAtRunEnd(options({ DISCORD_WEBHOOK_URL: "https://evil.example/api/webhooks/1/x" }));
    expect(refused).toMatchObject({ status: "failed" });
    expect(JSON.stringify(events())).not.toContain("evil.example");

    const noReport = await notifyAtRunEnd({ ...options({ DISCORD_WEBHOOK_URL: WEBHOOK }), data: null });
    expect(noReport).toEqual({ status: "failed", reason: "no report to send (report_failed)" });
  });

  it("does not throw even when the event log cannot be written", async () => {
    const broken = {
      write: () => {
        throw new Error("read-only file system");
      },
    };
    const result = await notifyAtRunEnd({ ...options({ DISCORD_WEBHOOK_URL: "not a url" }), events: broken });
    expect(result).toMatchObject({ status: "failed" });
  });
});
