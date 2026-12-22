import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { QueueStore, QueueStoreError } from "./QueueStore.js";

describe("QueueStore", () => {
  let dir: string;
  let dbPath: string;
  let store: QueueStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-queue-"));
    dbPath = join(dir, "sub", "queue.sqlite");
    store = new QueueStore(dbPath);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("registers a candidate once and is idempotent on repeat registration", () => {
    const first = store.registerCandidate("Tests\\Feature\\FlakyTest::it_sometimes_fails");
    expect(first.state).toBe("candidate");
    expect(first.attempts).toBe(0);

    const second = store.registerCandidate("Tests\\Feature\\FlakyTest::it_sometimes_fails");
    expect(second.id).toBe(first.id);
    expect(second.updatedAt).toBe(first.updatedAt);
  });

  it("confirms a candidate as flaky with its category and notes", () => {
    store.registerCandidate("t1");
    const confirmed = store.confirmFlaky("t1", {
      flakeRate: 0.3,
      category: "race",
      notes: "fails under --order-by=random about 3/10 runs",
    });
    expect(confirmed.state).toBe("confirmed_flaky");
    expect(confirmed.flakeRate).toBe(0.3);
    expect(confirmed.category).toBe("race");
  });

  it("records a hypothesis onto an already-confirmed test without changing its state", () => {
    store.registerCandidate("t1");
    store.confirmFlaky("t1", { flakeRate: 0.2, category: "unknown", notes: "awaiting hypothesis" });

    const updated = store.recordHypothesis("t1", { category: "race", notes: "two writers race on a shared counter" });
    expect(updated.recorded).toBe(true);
    expect(updated.task.state).toBe("confirmed_flaky");
    expect(updated.task.category).toBe("race");
    expect(updated.task.notes).toBe("[hypothesis] two writers race on a shared counter");

    // callable again, e.g. the agent revises its hypothesis: append-only, the first one is kept
    const revised = store.recordHypothesis("t1", { category: "time", notes: "actually it's a clock issue" });
    expect(revised.task.category).toBe("time");
    expect(revised.task.notes).toBe("[hypothesis] two writers race on a shared counter\n[hypothesis] actually it's a clock issue");
  });

  it("appends a hypothesis to a task the Fixer already claimed, leaving its state, claim and lease alone", () => {
    store.registerCandidate("t1");
    store.confirmFlaky("t1", { flakeRate: 0.2, category: "unknown", notes: "awaiting hypothesis" });
    const claimed = store.claimForFixing("fixer-1", 60_000)!;

    const result = store.recordHypothesis("t1", { category: "race", notes: "two writers race" });

    expect(result.recorded).toBe(true);
    expect(result.state).toBe("fixing");
    expect(result.task.state).toBe("fixing");
    expect(result.task.claimedBy).toBe("fixer-1");
    expect(result.task.leaseExpiresAt).toBe(claimed.leaseExpiresAt);
    expect(result.task.attempts).toBe(claimed.attempts);
    expect(result.task.category).toBe("race"); // filled in because it was still unknown
    expect(result.task.notes).toBe("[hypothesis] two writers race");
  });

  it("skips (never throws) a hypothesis for a task in any other state, and still throws for an unknown test", () => {
    store.registerCandidate("t1");
    const result = store.recordHypothesis("t1", { category: "race", notes: "n" });
    expect(result.recorded).toBe(false);
    expect(result.state).toBe("candidate");
    expect(store.getByTestId("t1")?.notes ?? null).toBeNull();
    expect(() => store.recordHypothesis("nope", { category: "race", notes: "n" })).toThrow(QueueStoreError);
  });

  it("opens a database from before last_checked_at existed (a resumed older run)", () => {
    store.close();
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const old = new DatabaseSync(dbPath);
    old.exec("ALTER TABLE tasks DROP COLUMN last_checked_at");
    old.exec("INSERT INTO tasks (test_id, state, updated_at) VALUES ('t1', 'fixed', '2026-01-01T00:00:00.000Z')");
    old.close();

    store = new QueueStore(dbPath);
    const due = store.nextFixedDueForCheck(1_000)!;
    expect(due.testId).toBe("t1");
    store.recordFixedCheck(due.id);
    expect(store.nextFixedDueForCheck(60_000)).toBeNull();
    expect(store.getByTestId("t1")?.updatedAt).toBe("2026-01-01T00:00:00.000Z"); // a check is not a state change
  });

  it("refuses to confirm a test that is not a candidate", () => {
    store.registerCandidate("t1");
    store.confirmFlaky("t1", { flakeRate: 0.1, category: "unknown", notes: "n" });
    expect(() => store.confirmFlaky("t1", { flakeRate: 0.1, category: "unknown", notes: "n" })).toThrow(
      QueueStoreError
    );
  });

  it("marks an always-failing candidate as broken, report-only", () => {
    store.registerCandidate("t1");
    const broken = store.markBroken("t1", "fails on every run, not flaky");
    expect(broken.state).toBe("broken");
    expect(broken.notes).toContain("fails on every run");
  });

  it("claims a confirmed_flaky task, sets a lease, and increments attempts", () => {
    store.registerCandidate("t1");
    store.confirmFlaky("t1", { flakeRate: 0.2, category: "time", notes: "n" });

    const claimed = store.claimForFixing("fixer-1", 30_000);
    expect(claimed?.state).toBe("fixing");
    expect(claimed?.claimedBy).toBe("fixer-1");
    expect(claimed?.attempts).toBe(1);
    expect(claimed?.leaseExpiresAt).not.toBeNull();
  });

  it("returns null when nothing is claimable", () => {
    expect(store.claimForFixing("fixer-1", 30_000)).toBeNull();
  });

  it("never lets two claimers take the same task", () => {
    store.registerCandidate("t1");
    store.confirmFlaky("t1", { flakeRate: 0.2, category: "time", notes: "n" });

    const first = store.claimForFixing("fixer-1", 30_000);
    const second = store.claimForFixing("fixer-2", 30_000);
    expect(first).not.toBeNull();
    expect(second).toBeNull();
  });

  it("lets a second worker reclaim a task whose lease expired", () => {
    let now = new Date("2026-01-01T00:00:00.000Z");
    const clockStore = new QueueStore(join(dir, "sub2", "q2.sqlite"), { clock: () => now });
    try {
      clockStore.registerCandidate("t1");
      clockStore.confirmFlaky("t1", { flakeRate: 0.2, category: "time", notes: "n" });
      const claimed = clockStore.claimForFixing("fixer-1", 10_000);
      expect(claimed?.claimedBy).toBe("fixer-1");

      // fixer-1 dies; time passes well beyond its 10s lease. A still-live lease would refuse this.
      now = new Date(now.getTime() + 60_000);
      const reclaimed = clockStore.claimForFixing("fixer-2", 10_000);
      expect(reclaimed?.claimedBy).toBe("fixer-2");
      expect(reclaimed?.attempts).toBe(2);
    } finally {
      clockStore.close();
    }
  });

  it("completes the fixing lifecycle: claim -> markFixed, by the owning worker only", () => {
    store.registerCandidate("t1");
    store.confirmFlaky("t1", { flakeRate: 0.2, category: "time", notes: "n" });
    const claimed = store.claimForFixing("fixer-1", 30_000);
    expect(claimed).not.toBeNull();

    expect(() => store.markFixed(claimed!.id, "someone-else")).toThrow(QueueStoreError);

    const fixed = store.markFixed(claimed!.id, "fixer-1");
    expect(fixed.state).toBe("fixed");
    expect(fixed.claimedBy).toBeNull();
    expect(fixed.leaseExpiresAt).toBeNull();
  });

  it("moves a task to needs_human after an exhausted fix attempt", () => {
    store.registerCandidate("t1");
    store.confirmFlaky("t1", { flakeRate: 0.2, category: "time", notes: "n" });
    const claimed = store.claimForFixing("fixer-1", 30_000)!;

    const result = store.markNeedsHuman(claimed.id, "fixer-1", "exhausted 3 attempts");
    expect(result.state).toBe("needs_human");
    expect(result.notes).toBe("exhausted 3 attempts");
  });

  it("returns a failed-but-retryable task back to confirmed_flaky, claimable again", () => {
    store.registerCandidate("t1");
    store.confirmFlaky("t1", { flakeRate: 0.2, category: "time", notes: "n" });
    const claimed = store.claimForFixing("fixer-1", 30_000)!;

    const returned = store.returnToQueue(claimed.id, "fixer-1", "verification failed once");
    expect(returned.state).toBe("confirmed_flaky");
    expect(returned.claimedBy).toBeNull();

    const reclaimed = store.claimForFixing("fixer-2", 30_000);
    expect(reclaimed?.claimedBy).toBe("fixer-2");
    expect(reclaimed?.attempts).toBe(2);
  });

  it("returnToQueueKeepingAttempt releases the task as if it had never been claimed, notes included", () => {
    store.registerCandidate("t1");
    store.confirmFlaky("t1", { flakeRate: 0.2, category: "time", notes: "[hypothesis] n" });
    const claimed = store.claimForFixing("fixer-1", 30_000)!;

    expect(store.returnToQueueKeepingAttempt(claimed.id, "fixer-1")).toMatchObject({
      state: "confirmed_flaky",
      attempts: 0,
      claimedBy: null,
      leaseExpiresAt: null,
      notes: "[hypothesis] n",
    });
  });

  it("releaseHeldBy gives back only the tasks that worker holds, without using their attempt", () => {
    for (const id of ["t1", "t2"]) {
      store.registerCandidate(id);
      store.confirmFlaky(id, { flakeRate: 0.2, category: "time", notes: "n" });
    }
    const mine = store.claimForFixing("fixer-1", 30_000)!;
    const other = store.claimForFixing("fixer-2", 30_000)!;

    store.releaseHeldBy("fixer-1");

    expect(store.getById(mine.id)).toMatchObject({ state: "confirmed_flaky", claimedBy: null, attempts: 0 });
    expect(store.getById(other.id)).toMatchObject({ state: "fixing", claimedBy: "fixer-2", attempts: 1 });
  });

  it("listKnownFlaky: confirmed_flaky, needs_human and order_dependent tests only", () => {
    const ids = ["broken", "candidate", "fixed", "human", "ordered", "queued", "unstable"];
    for (const id of ids) store.registerCandidate(id);
    store.markBroken("broken", "n");
    store.markUnstableEnvironment("unstable", "n");
    const confirm = (id: string, category: "race" | "order_dependent"): void => {
      store.confirmFlaky(id, { flakeRate: 0.1, category, notes: "n" });
    };
    confirm("fixed", "race");
    store.markFixed(store.claimForFixing("f", 30_000)!.id, "f");
    confirm("human", "race");
    store.markNeedsHuman(store.claimForFixing("f", 30_000)!.id, "f", "n");
    confirm("ordered", "order_dependent");
    confirm("queued", "race");

    expect(store.listKnownFlaky()).toEqual(["human", "ordered", "queued"]);
  });

  it("renews a lease only for the worker that holds it", () => {
    store.registerCandidate("t1");
    store.confirmFlaky("t1", { flakeRate: 0.2, category: "time", notes: "n" });
    const claimed = store.claimForFixing("fixer-1", 5_000)!;

    const renewed = store.renewLease(claimed.id, "fixer-1", 60_000);
    expect(new Date(renewed.leaseExpiresAt!).getTime()).toBeGreaterThan(
      new Date(claimed.leaseExpiresAt!).getTime()
    );

    expect(() => store.renewLease(claimed.id, "someone-else", 60_000)).toThrow(QueueStoreError);
  });

  it("reclaims every expired lease and leaves state untouched", () => {
    let now = new Date("2026-01-01T00:00:00.000Z");
    const clockDb = join(dir, "sub3", "q3.sqlite");
    const clockStore = new QueueStore(clockDb, { clock: () => now });
    try {
      clockStore.registerCandidate("t1");
      clockStore.confirmFlaky("t1", { flakeRate: 0.2, category: "time", notes: "n" });
      clockStore.claimForFixing("fixer-1", 10_000);

      now = new Date(now.getTime() + 60_000);
      const reclaimed = clockStore.reclaimExpiredLeases();
      expect(reclaimed).toHaveLength(1);
      expect(reclaimed[0]?.state).toBe("fixing"); // state is untouched; only the lease is cleared
      expect(reclaimed[0]?.claimedBy).toBeNull();
    } finally {
      clockStore.close();
    }
  });

  it("recovers a dead worker's claimed task atomically through a second connection to the same file", () => {
    let now = new Date("2026-01-01T00:00:00.000Z");
    const sharedPath = join(dir, "shared.sqlite");
    const workerA = new QueueStore(sharedPath, { clock: () => now });
    workerA.registerCandidate("t1");
    workerA.confirmFlaky("t1", { flakeRate: 0.2, category: "time", notes: "n" });
    const claimed = workerA.claimForFixing("fixer-a", 10_000);
    expect(claimed?.claimedBy).toBe("fixer-a");
    workerA.close(); // simulate the process dying: close its own connection

    now = new Date(now.getTime() + 60_000); // past the 10s lease
    const workerB = new QueueStore(sharedPath, { clock: () => now });
    try {
      const reclaimed = workerB.claimForFixing("fixer-b", 10_000);
      expect(reclaimed?.claimedBy).toBe("fixer-b");
      expect(reclaimed?.attempts).toBe(2);
    } finally {
      workerB.close();
    }
  });

  it("lists tasks by state", () => {
    store.registerCandidate("t1");
    store.registerCandidate("t2");
    store.confirmFlaky("t2", { flakeRate: 0.2, category: "time", notes: "n" });

    expect(store.listByState("candidate").map((task) => task.testId)).toEqual(["t1"]);
    expect(store.listByState("confirmed_flaky").map((task) => task.testId)).toEqual(["t2"]);
  });
});
