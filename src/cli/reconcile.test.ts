import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { QueueStore } from "../queue/QueueStore.js";
import { firstEventAfter, reconcileNoTaskFinishedDuringGap, type EventRecord } from "./reconcile.js";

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
