import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NightShiftEvent } from "../events/EventLog.js";
import { lastErrorMessage } from "../supervisor/Supervisor.js";
import { ignoredFlakyField, parseIgnoredFlaky } from "../verifier/ignoredFlaky.js";
import { buildMorningReport, renderMorningReport, writeMorningReport } from "./morningReport.js";

function event(type: string, detail: string, task: string | null = null): NightShiftEvent {
  return { timestamp: "2026-12-22T01:00:00.000Z", agent: "supervisor", task, type, detail };
}

describe("morning report", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-report-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("counts crashes and restarts per role, with the last crash message", () => {
    const report = buildMorningReport("run-1", [
      event("worker_crashed", "role=hunter exitCode=1 signal=null lastError=first"),
      event("worker_restarted", "role=hunter restartCount=1 backoffMs=1000"),
      event("worker_crashed", "role=hunter exitCode=1 signal=null lastError=Error: boom"),
      event("worker_restarted", "role=hunter restartCount=2 backoffMs=2000"),
      event("worker_crashed", "role=fixer exitCode=null signal=SIGKILL lastError=no stderr captured"),
      event("heartbeat", "alive"),
      event("confirmed_flaky", "state=fixing flakeRate=0.5", "FooTest::a"),
      event("confirmed_flaky", "state=confirmed_flaky flakeRate=0.5", "FooTest::a"),
      event("fixed", "commit abc", "FooTest::a"),
      event("run_failed", "reason=worker_exhausted role=fixer crashed 6 times in 10 min (max 5)"),
      event("run_stopped", "worker_exhausted"),
    ]);

    expect(report.workers.hunter).toEqual({ crashes: 2, restarts: 2, lastCrash: "Error: boom" });
    expect(report.workers.fixer).toEqual({ crashes: 1, restarts: 0, lastCrash: "no stderr captured" });
    expect(report.tasks.confirmed_flaky).toBe(1);
    expect(report.tasks.fixed).toBe(1);
    expect(report.stopReason).toBe("worker_exhausted");
    expect(report.runFailed).toContain("role=fixer");
  });

  it("counts a pre-resume session logged by an older version, and reports only the latest session's outcome", () => {
    const report = buildMorningReport("run-3", [
      event("run_started", "runId=run-3"),
      event("worker_exited", "role=hunter code=1 signal=null clean=false"),
      event("worker_restarting", "role=hunter attempt=1 backoffMs=1000"),
      event("worker_exited", "role=fixer code=0 signal=null clean=true"),
      event("run_failed", "reason=worker_halted role=hunter"),
      event("run_stopped", "worker_halted"),
      event("run_resumed", "runId=run-3 remainingHours=0.1"),
      event("worker_exited", "role=hunter code=1 signal=null clean=false"),
      event("worker_crashed", "role=hunter exitCode=1 signal=null lastError=Error: new"),
      event("worker_restarted", "role=hunter restartCount=1 backoffMs=1000"),
      event("run_stopped", "deadline_reached"),
    ]);

    expect(report.sessions).toBe(2);
    expect(report.workers.hunter).toEqual({ crashes: 2, restarts: 2, lastCrash: "Error: new" });
    expect(report.workers.fixer.crashes).toBe(0); // a clean exit is not a crash
    expect(report.stopReason).toBe("deadline_reached");
    expect(report.runFailed).toBeNull();
  });

  it("lists each flaky test ignored while judging fixes once, whatever characters its name has", () => {
    const awkward = 'FooTest::it lists drops, "live" [first]';
    const verified = (names: string[]): NightShiftEvent => event("verified", `ok=true reason=none ${ignoredFlakyField(names)} knownBroken=0 excluded=[]`, "FooTest::x");
    const report = buildMorningReport("run-5", [
      verified(["FooTest::b", awkward]),
      verified(["FooTest::b"]),
      verified([]),
      event("verified", "ok=true reason=none knownBroken=0 excluded=[]", "FooTest::x"), // from an older version
    ]);

    expect(report.ignoredFlaky).toEqual(["FooTest::b", awkward]);
    expect(renderMorningReport(report)).toContain(`ignoredFlaky: 2\n- FooTest::b\n- ${awkward}\n`);
    expect(parseIgnoredFlaky(`${ignoredFlakyField(["FooTest::b", awkward]).slice(0, -5)}… [truncated 9 chars]`)).toEqual(["FooTest::b"]);
    // a count, then at most 5 names; the older form without a count still reads
    const seven = ["a", "b", "c", "d", "e", "f", "g"];
    expect(ignoredFlakyField(seven)).toBe('ignoredFlaky=7 ["a","b","c","d","e"]');
    expect(parseIgnoredFlaky(`ok=true ${ignoredFlakyField(seven)} knownBroken=0`)).toEqual(["a", "b", "c", "d", "e"]);
    expect(parseIgnoredFlaky('ok=true ignoredFlaky=["x","y"] knownBroken=0')).toEqual(["x", "y"]);
  });

  it("counts soak rounds, regression checks and regressions; a regressed fix is no longer counted as fixed", () => {
    const report = buildMorningReport("run-4", [
      event("round_finished", "mode=full_suite seed=1 exit=0 cases=9 durationMs=5"),
      event("round_finished", "mode=full_suite seed=2 exit=0 cases=9 durationMs=5 phase=soak"),
      event("run_resumed", "runId=run-4"),
      event("round_finished", "mode=full_suite seed=3 exit=0 cases=9 durationMs=5 phase=soak"),
      event("fixed", "", "FooTest::a"),
      event("fixed", "", "FooTest::b"),
      event("regression_check_finished", "holds=true isolated=20/20 fullSuite=3/3 excluded=[]", "FooTest::a"),
      event("regression_check_finished", "holds=false isolated=4/5 fullSuite=0/0 excluded=[]", "FooTest::b"),
      event("regression_detected", "d", "FooTest::b"),
      event("needs_human", "d", "FooTest::b"),
    ]);

    expect(report.soakRounds).toBe(2);
    expect(report.regressionChecks).toBe(2);
    expect(report.regressions).toEqual(["FooTest::b"]);
    expect(report.tasks.fixed).toBe(1);
    expect(report.tasks.needs_human).toBe(1);
    expect(renderMorningReport(report)).toContain("- Soak rounds: 2\n- Regression checks: 2\n- Regressions: 1\n  - FooTest::b");
  });

  it("writes morning-report.md and .json from the run's events.jsonl", () => {
    mkdirSync(join(dir, "run-2"), { recursive: true });
    const lines = [
      event("worker_crashed", "role=fixer exitCode=1 signal=null lastError=Error: a | b"),
      event("worker_restarted", "role=fixer restartCount=1 backoffMs=1000"),
      event("run_stopped", "deadline_reached"),
    ];
    writeFileSync(join(dir, "run-2", "events.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

    writeMorningReport(dir, "run-2");

    const md = readFileSync(join(dir, "run-2", "morning-report.md"), "utf8");
    expect(md).toContain("| hunter | 0 | 0 |  |");
    expect(md).toContain("| fixer | 1 | 1 | Error: a \\| b |");
    expect(md).toContain("Stopped: deadline_reached");
    const json = JSON.parse(readFileSync(join(dir, "run-2", "morning-report.json"), "utf8")) as { workers: { fixer: { restarts: number } } };
    expect(json.workers.fixer.restarts).toBe(1);
  });
});

describe("lastErrorMessage", () => {
  it("keeps only the first 500 chars of the last error, redacted", () => {
    const long = `fatal: Error: ${"x".repeat(1_000)}`;
    const message = lastErrorMessage(`noise\n${long}\n`, {});
    expect(message).toHaveLength(500);
    expect(message.startsWith("fatal: Error: x")).toBe(true);
  });

  it("falls back to the last line when nothing looks like an error, and to a placeholder for no output", () => {
    expect(lastErrorMessage("one\ntwo\n", {})).toBe("two");
    expect(lastErrorMessage("", {})).toBe("no stderr captured");
  });

  // eslint-disable-next-line sonarjs/no-hardcoded-passwords -- fake secrets: this test checks they are redacted
  it("redacts secret env values and password=/token: style assignments", () => {
    // eslint-disable-next-line sonarjs/no-hardcoded-passwords -- fake secret fixture
    const message = lastErrorMessage("Error: connect failed password=abc123 token: t0k3n using s3cr3t-value", {
      REDIS_SECRET: "s3cr3t-value",
      HOME: "/home/x",
    });
    // eslint-disable-next-line sonarjs/no-hardcoded-passwords -- the redacted output, no real secret
    expect(message).toBe("Error: connect failed password=[redacted] token: [redacted] using [redacted]");
  });
});
