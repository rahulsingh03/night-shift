import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { QueueStore } from "../queue/QueueStore.js";
import { createGetTaskTool } from "./fixerQueueTools.js";
import { callTool } from "./testHelpers.js";

describe("createGetTaskTool", () => {
  let dir: string;
  let store: QueueStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-fixerqueuetool-"));
    store = new QueueStore(join(dir, "queue.sqlite"));
    store.registerCandidate("FooTest::t");
    store.confirmFlaky("FooTest::t", { flakeRate: 0.3, category: "race", notes: "two writers race" });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns the task's current state, category and notes", async () => {
    const getTask = createGetTaskTool(store);
    const result = await callTool(getTask, { testId: "FooTest::t" });
    expect(result).toMatchObject({ found: true, state: "confirmed_flaky", category: "race", notes: "two writers race" });
  });

  it("reports found: false for an unknown test id, instead of throwing", async () => {
    const getTask = createGetTaskTool(store);
    const result = await callTool(getTask, { testId: "nope" });
    expect(result).toEqual({ found: false });
  });

  it("is read-only and has no state-changing effect on the store", async () => {
    const getTask = createGetTaskTool(store);
    await callTool(getTask, { testId: "FooTest::t" });
    expect(store.getByTestId("FooTest::t")?.state).toBe("confirmed_flaky"); // unchanged
  });
});
