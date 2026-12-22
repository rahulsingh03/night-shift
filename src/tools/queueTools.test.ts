import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { QueueStore } from "../queue/QueueStore.js";
import { createRecordHypothesisTool } from "./queueTools.js";
import { callTool } from "./testHelpers.js";

describe("createRecordHypothesisTool", () => {
  let dir: string;
  let store: QueueStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-queuetool-"));
    store = new QueueStore(join(dir, "queue.sqlite"));
    store.registerCandidate("t1");
    store.confirmFlaky("t1", { flakeRate: 0.2, category: "unknown", notes: "pending" });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("records a valid category and notes through the tool, same as calling QueueStore directly", async () => {
    const recordHypothesis = createRecordHypothesisTool(store);
    const result = await callTool(recordHypothesis, {
      testId: "t1",
      category: "race",
      notes: "two writers race on shared state",
    });

    // append-only: the hypothesis line follows the existing notes
    expect(result).toEqual({ testId: "t1", category: "race", notes: "pending\n[hypothesis] two writers race on shared state" });
    expect(store.getByTestId("t1")?.category).toBe("race");
  });

  it("rejects a category outside the fixed list, instead of silently storing garbage", async () => {
    const recordHypothesis = createRecordHypothesisTool(store);
    await expect(
      callTool(recordHypothesis, { testId: "t1", category: "hallucinated", notes: "n" })
    ).rejects.toThrow(/category must be one of/);
  });

  it("propagates QueueStore's own error for an unknown test id", async () => {
    const recordHypothesis = createRecordHypothesisTool(store);
    await expect(callTool(recordHypothesis, { testId: "nope", category: "race", notes: "n" })).rejects.toThrow();
  });
});
