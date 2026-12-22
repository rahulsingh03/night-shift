import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../events/EventLog.js";
import { QueueStore } from "../queue/QueueStore.js";
import { ModelKeyRejectedError } from "../supervisor/workerHalt.js";
import { FakeHunterAgent } from "./HunterAgent.js";
import { HunterTallyStore } from "./HunterTallyStore.js";
import {
  applyObservations,
  filterForTestId,
  hypothesizeForConfirmed,
  selectIsolatedRerunCandidates,
} from "./runHunter.js";
import type { TestCaseResult } from "../testrunner/types.js";

function caseOf(name: string, classname: string, status: TestCaseResult["status"], message?: string): TestCaseResult {
  return { name, classname, status, ...(message !== undefined ? { message } : {}) };
}

describe("applyObservations", () => {
  let dir: string;
  let queue: QueueStore;
  let tallies: HunterTallyStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-runhunter-"));
    queue = new QueueStore(join(dir, "queue.sqlite"));
    tallies = new HunterTallyStore(join(dir, "tallies.sqlite"));
  });

  afterEach(() => {
    queue.close();
    tallies.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("registers a never-seen test as a candidate and records its first observation", () => {
    const outcomes = applyObservations([caseOf("it works", "C", "passed")], queue, tallies, 10);
    expect(outcomes).toEqual([]); // 1 round: still pending
    expect(queue.getByTestId("C::it works")?.state).toBe("candidate");
    expect(tallies.roundsSeen("C::it works")).toBe(1);
  });

  it("only suspects a test flaky at 10+ rounds with a pass and a fail: it stays a candidate, tally kept, until post-reset confirmation", () => {
    for (let i = 0; i < 9; i += 1) {
      applyObservations([caseOf("t", "C", i % 2 === 0 ? "passed" : "failed", "boom")], queue, tallies, 10);
    }
    const outcomes = applyObservations([caseOf("t", "C", "failed", "boom")], queue, tallies, 10);
    expect(outcomes).toEqual([{ testId: "C::t", classification: "suspected_flaky" }]);
    expect(queue.getByTestId("C::t")?.state).toBe("candidate");
    expect(tallies.roundsSeen("C::t")).toBe(10);
  });

  it("marks an always-failing test broken (report only) and stops tracking it", () => {
    for (let i = 0; i < 10; i += 1) {
      applyObservations([caseOf("t", "C", "failed", "always fails")], queue, tallies, 10);
    }
    expect(queue.getByTestId("C::t")?.state).toBe("broken");
    expect(tallies.get("C::t")).toBeNull();
  });

  it("stops tracking an always-passing test once ignored", () => {
    for (let i = 0; i < 10; i += 1) applyObservations([caseOf("t", "C", "passed")], queue, tallies, 10);
    expect(queue.getByTestId("C::t")?.state).toBe("candidate"); // never promoted
    expect(tallies.get("C::t")).toBeNull(); // but no longer tracked
  });

  it("ignores skipped cases entirely: no candidate, no tally", () => {
    applyObservations([caseOf("t", "C", "skipped")], queue, tallies, 10);
    expect(queue.getByTestId("C::t")).toBeNull();
    expect(tallies.get("C::t")).toBeNull();
  });

  it("skips a test already past 'candidate' in the queue, so Hunter never redoes Fixer's work", () => {
    queue.registerCandidate("C::t");
    queue.confirmFlaky("C::t", { flakeRate: 0.5, category: "race", notes: "already confirmed by an earlier run" });

    const outcomes = applyObservations([caseOf("t", "C", "failed", "boom")], queue, tallies, 10);
    expect(outcomes).toEqual([]);
    expect(tallies.roundsSeen("C::t")).toBe(0); // never even tallied
    expect(queue.getByTestId("C::t")?.notes).toBe("already confirmed by an earlier run"); // untouched
  });
});

describe("hypothesizeForConfirmed", () => {
  let dir: string;
  let queue: QueueStore;
  let tallies: HunterTallyStore;
  let events: EventLog;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-hypothesize-"));
    queue = new QueueStore(join(dir, "queue.sqlite"));
    tallies = new HunterTallyStore(join(dir, "tallies.sqlite"));
    events = new EventLog(join(dir, "runs", "r1", "events.jsonl"), "hunter");
    queue.registerCandidate("C::t");
    queue.confirmFlaky("C::t", { flakeRate: 0.3, category: "unknown", notes: "awaiting hypothesis" });
    tallies.record("C::t", "failed", "Connection refused: redis");
  });

  afterEach(() => {
    queue.close();
    tallies.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes the fake agent's hypothesis onto the queue and clears the tally", async () => {
    // a rejected key is not a per-task error to log and skip: it must reach the loop, which halts
    const rejected = new ModelKeyRejectedError("check OPENAI_API_KEY", "401");
    await expect(hypothesizeForConfirmed(["C::t"], queue, tallies, { hypothesize: () => Promise.reject(rejected) }, events)).rejects.toBe(rejected);

    await hypothesizeForConfirmed(["C::t"], queue, tallies, new FakeHunterAgent(), events);

    const task = queue.getByTestId("C::t");
    expect(task?.category).toBe("external_service");
    expect(task?.notes).toContain("[fake-model]");
    expect(tallies.get("C::t")).toBeNull();
  });

  it("skips a testId whose tally or task has vanished, without throwing", async () => {
    await expect(
      hypothesizeForConfirmed(["C::does-not-exist"], queue, tallies, new FakeHunterAgent(), events)
    ).resolves.toEqual({ succeeded: 0, errors: 0 });
  });
});

describe("selectIsolatedRerunCandidates", () => {
  let dir: string;
  let queue: QueueStore;
  let tallies: HunterTallyStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-select-"));
    queue = new QueueStore(join(dir, "queue.sqlite"));
    tallies = new HunterTallyStore(join(dir, "tallies.sqlite"));
  });

  afterEach(() => {
    queue.close();
    tallies.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("orders candidates by rounds already seen, most first, and respects the limit", () => {
    tallies.record("FooTest::one", "passed"); // 1 round
    tallies.record("FooTest::two", "passed");
    tallies.record("FooTest::two", "failed", "x"); // 2 rounds
    tallies.record("FooTest::three", "passed");
    tallies.record("FooTest::three", "passed");
    tallies.record("FooTest::three", "failed", "x"); // 3 rounds

    expect(selectIsolatedRerunCandidates(tallies, queue, 2, 10)).toEqual(["FooTest::three", "FooTest::two"]);
  });

  it("excludes a test that has reached minRounds already (applyObservations would have decided it)", () => {
    for (let i = 0; i < 10; i += 1) tallies.record("C::done", i % 2 === 0 ? "passed" : "failed", "x");
    expect(selectIsolatedRerunCandidates(tallies, queue, 5, 10)).not.toContain("C::done");
  });

  it("excludes a test that the queue has already moved past 'candidate'", () => {
    tallies.record("C::t", "passed");
    queue.registerCandidate("C::t");
    queue.confirmFlaky("C::t", { flakeRate: 0.5, category: "race", notes: "n" });
    expect(selectIsolatedRerunCandidates(tallies, queue, 5, 10)).not.toContain("C::t");
  });
});

describe("filterForTestId", () => {
  it("extracts the method name after '::'", () => {
    expect(filterForTestId("Tests\\Feature\\FooTest::it does a thing")).toBe("it does a thing");
  });

  it("escapes PHPUnit --filter regex metacharacters in the name", () => {
    expect(filterForTestId("C::it reports status (expired)")).toBe("it reports status \\(expired\\)");
  });

  it("returns the whole string when there is no '::'", () => {
    expect(filterForTestId("justAName")).toBe("justAName");
  });
});
