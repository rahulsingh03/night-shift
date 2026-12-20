import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HunterTallyStore } from "./HunterTallyStore.js";

describe("HunterTallyStore", () => {
  let dir: string;
  let store: HunterTallyStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-tally-"));
    store = new HunterTallyStore(join(dir, "sub", "tallies.sqlite"));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts a test at zero rounds seen", () => {
    expect(store.roundsSeen("t1")).toBe(0);
    expect(store.get("t1")).toBeNull();
  });

  it("accumulates passed and failed counts across repeated record() calls", () => {
    store.record("t1", "passed");
    store.record("t1", "failed", "boom");
    store.record("t1", "passed");

    const tally = store.get("t1")!;
    expect(tally.passed).toBe(2);
    expect(tally.failed).toBe(1);
    expect(store.roundsSeen("t1")).toBe(3);
  });

  it("keeps a bounded sample of failure messages, not every one", () => {
    for (let i = 0; i < 10; i += 1) store.record("t1", "failed", `failure #${i}`);
    const tally = store.get("t1")!;
    expect(tally.failed).toBe(10);
    expect(tally.messages).toHaveLength(5); // MAX_SAMPLE_MESSAGES
    expect(tally.messages[0]).toBe("failure #0");
  });

  it("tracks separate tests independently", () => {
    store.record("t1", "passed");
    store.record("t2", "failed", "x");
    expect(store.roundsSeen("t1")).toBe(1);
    expect(store.roundsSeen("t2")).toBe(1);
    expect(store.get("t2")!.failed).toBe(1);
  });

  it("delete() clears a test's tally back to zero", () => {
    store.record("t1", "passed");
    store.delete("t1");
    expect(store.get("t1")).toBeNull();
    expect(store.roundsSeen("t1")).toBe(0);
  });

  it("listAll returns every tracked test", () => {
    store.record("a", "passed");
    store.record("b", "failed", "x");
    expect(store.listAll().map((row) => row.testId)).toEqual(["a", "b"]);
  });

  it("survives being reopened against the same file (durable resume)", () => {
    store.record("t1", "passed");
    store.record("t1", "failed", "boom");
    store.close();

    // afterEach closes whatever `store` now points to, so reassign rather than closing this twice.
    store = new HunterTallyStore(join(dir, "sub", "tallies.sqlite"));
    expect(store.roundsSeen("t1")).toBe(2);
    expect(store.get("t1")!.messages).toEqual(["boom"]);
  });
});
