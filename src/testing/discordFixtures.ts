import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { generateReport } from "../report/generateReport.js";
import type { ReportData } from "../report/reportData.js";
import { addFixBranch, ev, FIXTURE_START, initTargetRepo, writeRunFixture, type FixtureEvent } from "./reportFixtures.js";

/** Fixtures for the Discord reporter: a run that went through the real report generator, and a local webhook stand-in. */

// eslint-disable-next-line sonarjs/no-hardcoded-passwords -- fake secret: the tests check it never leaves the machine
export const FAKE_PASSWORD = "hunter2-fake-pw-9431";
export const FAKE_KEY = "sk-fakekey-abcdefghijklmnop1234";
export const DIFF_MARKER = "DIFF_BODY_MARKER_frozen_clock";
export const FOREIGN_PATH = "/Users/someone/secret/project/app.php";
export const WEBHOOK = "https://discord.com/api/webhooks/123456/fake-webhook-token-xyz";
export const MENTION_TEST = "Tests\\Feature\\MentionTest::it pings @everyone and <@123> with `ticks` *loud* _now_";
export const FIX_TEST = "Tests\\Feature\\Http\\CartTest::it totals the cart";
export const PLANTED_TEST = "Tests\\Flaky\\TimeFlakeTest::it stamps a receipt";
export const NOCODE_TEST = "Tests\\Feature\\Domain\\StockTest::it warms the stock";
export const GHOST_TEST = "Tests\\Feature\\Domain\\OrderTest::it creates the order";

const ACCEPTED = "ok=true reason=none isolated=50/50 fullSuite=10/10 targetPassed=10/10 targetRuns=[passed] ignoredFlaky=1 [\"Tests\\\\Feature\\\\X::y\"] knownBroken=0 excluded=[]";

export type RunKind = "normal" | "quiet" | "failed";

export interface ReportedRun {
  readonly runsRoot: string;
  readonly runId: string;
  readonly home: string;
  readonly data: ReportData;
}

function ts(minutes: number): string {
  return new Date(Date.parse(FIXTURE_START) + minutes * 60_000).toISOString();
}

function confirmed(minute: number, testId: string, failed: number, category: string): FixtureEvent {
  return ev(minute, "confirmed_flaky", `state=confirmed_flaky flakeRate=${failed / 10} category=${category} failed=${failed} of 10 runs after reset; afterReset passed=${10 - failed} failed=${failed}`, testId, "hunter");
}

function failedAttempt(minute: number, testId: string, error: string): FixtureEvent[] {
  return [
    ev(minute, "claimed", "attempt 3/3", testId),
    ev(minute, "verified", `ok=false reason=isolated_run_failed isolated=0/1 fullSuite=0/0 targetPassed=0/0 targetRuns=[] detail=${error}`, testId),
    ev(minute, "needs_human", `attempt=3/3 reason=isolated_run_failed; error text in the verified event at ${ts(minute)}`, testId),
  ];
}

function normalEvents(repo: string, home: string): FixtureEvent[] {
  return [
    confirmed(5, FIX_TEST, 4, "race"),
    ev(6, "branch_created", "nightshift/fix-cart", FIX_TEST),
    ev(9, "verified", ACCEPTED, FIX_TEST),
    ev(9, "fixed", "", FIX_TEST),
    confirmed(10, PLANTED_TEST, 2, "time"),
    ...failedAttempt(16, PLANTED_TEST, `isolated run 1/50 failed: password=${FAKE_PASSWORD} at ${home}/notes/private.txt and ${FOREIGN_PATH}`),
    confirmed(17, MENTION_TEST, 3, "order"),
    ev(17.5, "model_no_final_response", "attempt=2/3 truncated=true reason=empty_response finish=length turn=8", MENTION_TEST),
    ...failedAttempt(18, MENTION_TEST, `SQLSTATE[HY000] (Connection: mysql, Host: 127.0.0.1, Database: nightshift_test_fixer) key ${FAKE_KEY} in ${repo}/backend/tests/MentionTest.php`),
    ev(20, "marked_unstable_environment", "afterReset passed=50 failed=0 beforeReset passed=13 failed=1 reset=done adaptiveReruns=50/50", GHOST_TEST, "hunter"),
    confirmed(29, NOCODE_TEST, 1, "order"),
    ev(29, "branch_created", "nightshift/fix-nochange", NOCODE_TEST),
    ev(30, "verified", ACCEPTED, NOCODE_TEST),
    ev(30, "fixed", "", NOCODE_TEST),
    ev(31, "worker_crashed", `role=hunter exitCode=1 signal=null lastError=Error: key ${FAKE_KEY} posting to ${WEBHOOK}`),
    ev(31, "worker_restarted", "role=hunter restartCount=1 backoffMs=1000"),
  ];
}

/** Writes a run (with a target repo and fix branches), generates its report, and returns the report's own data. */
export function makeReportedRun(root: string, kind: RunKind = "normal", runId = "run-20261222-160000"): ReportedRun {
  const runsRoot = join(root, "night-shift", "runs");
  const home = join(root, "home");
  const repo = join(home, "programs", "drop2");
  initTargetRepo(repo, { "backend/tests/Feature/Http/CartTest.php": "<?php\n", "backend/app/Cart.php": "<?php\n" });
  addFixBranch(repo, "nightshift/fix-cart", { "backend/tests/Feature/Http/CartTest.php": `<?php\n// ${DIFF_MARKER}\n`, "backend/.env.testing": `DB_PASSWORD=${FAKE_PASSWORD}\n` });
  addFixBranch(repo, "nightshift/fix-nochange", { "backend/phpunit.nightshift.xml": "<phpunit/>\n" });
  const start = [
    ev(0, "run_started", `runId=${runId} model=openrouter:qwen/qwen4-35b-a3b`),
    ev(0, "config_resolved", `targetRepoPath=${repo} appSubdir=backend model=openrouter:qwen/qwen4-35b-a3b dbPassword=[redacted]`),
    ev(0, "round_template", `role=hunter command=${root}/night-shift/.work/hunter/backend/vendor/bin/pest`),
  ];
  let body: FixtureEvent[] = [];
  if (kind === "normal") body = normalEvents(repo, home);
  if (kind === "failed") body = [confirmed(5, FIX_TEST, 4, "race"), ev(50, "run_failed", "reason=model_key_rejected OPENROUTER_API_KEY was rejected (HTTP 401)")];
  const end = kind === "failed" ? [ev(51, "run_stopped", "model_key_rejected")] : [ev(360, "run_stopped", "deadline_reached")];
  writeRunFixture(runsRoot, {
    runId,
    run: { targetRepoPath: repo, model: "openrouter:qwen/qwen4-35b-a3b" },
    events: [...start, ...body, ...end],
    spend: [{ model: "openrouter:qwen/qwen4-35b-a3b", usd: 0, priced: false }],
  });
  const env = { NIGHTSHIFT_DB_PASSWORD: FAKE_PASSWORD, OPENROUTER_API_KEY: FAKE_KEY };
  const result = generateReport({ runsRoot, runId, env, nightShiftRoot: join(root, "night-shift"), home, tempRoot: root, now: new Date("2026-12-23T06:00:00Z") });
  return { runsRoot, runId, home, data: result.data };
}

export interface SeenRequest {
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
  readonly url: string;
}

export interface Reply {
  readonly status: number;
  readonly body?: string;
  readonly headers?: Record<string, string>;
  /** Never answer (for timeouts). */
  readonly hang?: boolean;
}

export interface FakeWebhook {
  readonly url: string;
  readonly requests: SeenRequest[];
  close(): Promise<void>;
}

/** A local stand-in for Discord: answers each request with `replies[n]` (the last one repeats). */
export async function startFakeWebhook(replies: readonly Reply[]): Promise<FakeWebhook> {
  const requests: SeenRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ headers: req.headers, body: Buffer.concat(chunks), url: req.url ?? "" });
      const reply = replies[Math.min(requests.length - 1, replies.length - 1)] ?? { status: 204 };
      if (reply.hang) return;
      res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
      res.end(reply.body ?? "");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/webhook`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** The JSON payload of a request, whether it was sent as JSON or as multipart/form-data. */
export async function payloadOf(request: SeenRequest): Promise<{ json: Record<string, unknown>; files: string[] }> {
  const type = String(request.headers["content-type"] ?? "");
  if (type.startsWith("application/json")) return { json: JSON.parse(request.body.toString("utf8")) as Record<string, unknown>, files: [] };
  const form = await new Response(request.body, { headers: { "content-type": type } }).formData();
  const files = [...form.entries()].filter(([name]) => name.startsWith("files[")).map(([, value]) => (value as File).name);
  return { json: JSON.parse(String(form.get("payload_json"))) as Record<string, unknown>, files };
}
