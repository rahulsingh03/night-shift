import { mkdtempSync, rmSync } from "node:fs";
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
    store.confirmFlaky("t1", { flakeRate: 0.2, category: "unknown", notes: "pending hypothesis" });

    const updated = store.recordHypothesis("t1", { category: "race", notes: "two writers race on a shared counter" });
    expect(updated.state).toBe("confirmed_flaky");
    expect(updated.category).toBe("race");
    expect(updated.notes).toBe("two writers race on a shared counter");

    // callable again, e.g. the agent revises its hypothesis
    const revised = store.recordHypothesis("t1", { category: "time", notes: "actually it's a clock issue" });
    expect(revised.category).toBe("time");
  });

  it("refuses to record a hypothesis for a test that isn't confirmed_flaky", () => {
    store.registerCandidate("t1");
    expect(() => store.recordHypothesis("t1", { category: "race", notes: "n" })).toThrow(QueueStoreError);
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
