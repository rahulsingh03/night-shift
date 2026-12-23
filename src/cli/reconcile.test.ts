import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { QueueStore } from "../queue/QueueStore.js";
import { firstEventAfter, parseReconcileArgs, reconcileNoTaskFinishedDuringGap, runReconcile, type EventRecord } from "./reconcile.js";

const KILL_AT = "2026-01-01T00:05:00.000Z";

describe("the reconcile command's arguments (they may be typed by a model)", () => {
  let root: string;
  let runsRoot: string;
  let outside: string;

  /** A run folder (or any folder) with the two files reconcile reads. */
  function makeRun(dir: string): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ timestamp: "2026-01-01T00:10:00.000Z", agent: "supervisor", task: null, type: "run_resumed", detail: "" })}\n`);
    new QueueStore(join(dir, "queue.sqlite")).close();
  }

  function reconcile(argv: readonly string[]): { code: number; out: string[]; err: string[] } {
    const out: string[] = [];
    const err: string[] = [];
    const code = runReconcile(argv, runsRoot, (line) => out.push(line), (line) => err.push(line));
    return { code, out, err };
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-reconcile-args-"));
    runsRoot = join(root, "runs");
    outside = join(root, "outside");
    makeRun(join(runsRoot, "run-1"));
    makeRun(outside);
    makeRun(join(root, "runs-evil")); // a sibling whose name starts with "runs"
    symlinkSync(outside, join(runsRoot, "linked"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("reconciles a real run", () => {
    expect(reconcile(["run-1", KILL_AT])).toEqual({ code: 0, out: ["PASS: no task finished during the dead window; every terminal state is logged."], err: [] });
  });

  it.each([
    [".."],
    ["../outside"],
    ["../runs-evil"],
    ["run-1/../../outside"],
    ["%2e%2e/outside"],
    ["..%2foutside"],
    ["..\\outside"],
    ["run-1\\..\\..\\outside"],
    ["/etc"],
    [""],
    [".hidden"],
    ["run-1\u0000"],
    ["a".repeat(200)],
  ])("refuses %j with exit 2 before reading anything", (runId) => {
    const result = reconcile([runId, KILL_AT]);
    expect(result.code).toBe(2);
    expect(result.out).toEqual([]);
    expect(result.err.join("\n")).toMatch(/not a run id|usage/);
  });

  it("refuses a run folder that is a symlink leading out of the runs folder", () => {
    const result = reconcile(["linked", KILL_AT]);
    expect(result).toEqual({ code: 2, out: [], err: ["linked leads outside the runs folder (a symlink); refused."] });
  });

  it("refuses a bad timestamp, a missing argument and an extra one", () => {
    expect(parseReconcileArgs(["run-1", "yesterday"])).toMatch(/is not an ISO timestamp/);
    expect(parseReconcileArgs(["run-1", "2026-13-45T99:00:00Z"])).toMatch(/is not an ISO timestamp/);
    expect(parseReconcileArgs(["run-1"])).toMatch(/^usage:/);
    expect(parseReconcileArgs(["run-1", KILL_AT, "extra"])).toMatch(/^usage:/);
    expect(parseReconcileArgs(["run-1", KILL_AT])).toEqual({ runId: "run-1", killAt: KILL_AT });
  });

  it("says a run is missing instead of creating an empty queue for it", () => {
    expect(reconcile(["run-2", KILL_AT])).toEqual({ code: 2, out: [], err: ["run-2 has no events.jsonl in the runs folder."] });
    rmSync(join(runsRoot, "run-1", "queue.sqlite"));
    expect(reconcile(["run-1", KILL_AT])).toEqual({ code: 2, out: [], err: ["run-1 has no queue.sqlite in the runs folder."] });
    expect(existsSync(join(runsRoot, "run-2"))).toBe(false);
    expect(readdirSync(join(runsRoot, "run-1"))).toEqual(["events.jsonl"]);
  });
});

function event(overrides: Partial<EventRecord>): EventRecord {
  return { timestamp: "2026-01-01T00:00:00.000Z", agent: "fixer", task: "FooTest::t", type: "fixed", detail: "", ...overrides };
}

describe("firstEventAfter", () => {
  it("finds the earliest event strictly after the given timestamp", () => {
    const events = [event({ timestamp: "2026-01-01T00:00:05.000Z" }), event({ timestamp: "2026-01-01T00:00:10.000Z" })];
    expect(firstEventAfter(events, "2026-01-01T00:00:03.000Z")).toBe("2026-01-01T00:00:05.000Z");
  });

  it("returns null when no event is after the given timestamp", () => {
    expect(firstEventAfter([event({ timestamp: "2026-01-01T00:00:00.000Z" })], "2026-01-01T00:01:00.000Z")).toBeNull();
  });
});

describe("reconcileNoTaskFinishedDuringGap", () => {
  let dir: string;
  let store: QueueStore;
  let now: Date;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-reconcile-"));
    now = new Date("2026-01-01T00:00:00.000Z");
    store = new QueueStore(join(dir, "queue.sqlite"), { clock: () => now });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function claimAndFix(testId: string): void {
    store.registerCandidate(testId);
    store.confirmFlaky(testId, { flakeRate: 0.3, category: "race", notes: "n" });
    store.claimForFixing("fixer-1", 60_000);
    store.markFixed(store.getByTestId(testId)!.id, "fixer-1");
  }

  it("passes when every terminal task has a matching logged event, outside the dead window", () => {
    now = new Date("2026-01-01T00:00:00.000Z");
    claimAndFix("FooTest::a");

    const events = [event({ timestamp: "2026-01-01T00:00:00.000Z", task: "FooTest::a", type: "fixed" })];
    const report = reconcileNoTaskFinishedDuringGap(store, events, "2026-01-01T00:05:00.000Z", "2026-01-01T00:10:00.000Z");

    expect(report).toEqual({ ok: true, violations: [] });
  });

  it("fails when a task's updatedAt falls strictly inside the dead window (kill .. resume)", () => {
    now = new Date("2026-01-01T00:07:00.000Z"); // inside the dead window below
    claimAndFix("FooTest::a");

    const events = [event({ timestamp: "2026-01-01T00:07:00.000Z", task: "FooTest::a", type: "fixed" })];
    const report = reconcileNoTaskFinishedDuringGap(store, events, "2026-01-01T00:05:00.000Z", "2026-01-01T00:10:00.000Z");

    expect(report.ok).toBe(false);
    expect(report.violations[0]).toContain("inside the dead window");
  });

  it("fails when a terminal state has no matching logged event at all", () => {
    now = new Date("2026-01-01T00:00:00.000Z");
    claimAndFix("FooTest::a");

    const report = reconcileNoTaskFinishedDuringGap(store, [], "2026-01-01T00:05:00.000Z", "2026-01-01T00:10:00.000Z");

    expect(report.ok).toBe(false);
    expect(report.violations[0]).toContain("no \"fixed\" event");
  });

  it("ignores non-terminal tasks entirely (candidate, confirmed_flaky, fixing)", () => {
    store.registerCandidate("FooTest::pending");
    store.registerCandidate("FooTest::inflight");
    store.confirmFlaky("FooTest::inflight", { flakeRate: 0.2, category: "race", notes: "n" });
    store.claimForFixing("fixer-1", 60_000);

    const report = reconcileNoTaskFinishedDuringGap(store, [], "2026-01-01T00:05:00.000Z", "2026-01-01T00:10:00.000Z");

    expect(report).toEqual({ ok: true, violations: [] });
  });

  it("checks needs_human and broken with their own event type names", () => {
    now = new Date("2026-01-01T00:00:00.000Z");
    store.registerCandidate("FooTest::broken");
    store.markBroken("FooTest::broken", "always fails");

    const okReport = reconcileNoTaskFinishedDuringGap(
      store,
      [event({ task: "FooTest::broken", type: "marked_broken" })],
      "2026-01-01T00:05:00.000Z",
      "2026-01-01T00:10:00.000Z"
    );
    expect(okReport.ok).toBe(true);

    const failReport = reconcileNoTaskFinishedDuringGap(store, [], "2026-01-01T00:05:00.000Z", "2026-01-01T00:10:00.000Z");
    expect(failReport.ok).toBe(false);
    expect(failReport.violations[0]).toContain('no "marked_broken" event');
  });
});
