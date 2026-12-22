import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { QueueStore } from "../queue/QueueStore.js";
import { measuredFlakeRate, measuredNotesLine, stripModelRates } from "./flakeMeasurement.js";

describe("measuredFlakeRate", () => {
  it("is the failure share of the measured runs, not the pass share", () => {
    expect(measuredFlakeRate({ passed: 8, failed: 2 })).toBe(0.2);
    expect(measuredFlakeRate({ passed: 1, failed: 2 })).toBe(0.667);
    expect(measuredFlakeRate({ passed: 0, failed: 0 })).toBe(0);
  });

  it("writes a [measured] notes line from the counts", () => {
    expect(measuredNotesLine({ passed: 3, failed: 1 })).toBe("[measured] flakeRate=0.25 failed=1 of 4 runs after reset");
  });

  it("strips any rate or percentage a model wrote", () => {
    expect(stripModelRates("flake rate ~85%; shared redis key")).not.toMatch(/85|flake rate/);
    expect(stripModelRates("fails 90% of the time")).toBe("fails [rate removed] of the time");
  });
});

describe("QueueStore.recordHypothesis keeps the code-measured rate", () => {
  let dir: string;
  let store: QueueStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-measure-"));
    store = new QueueStore(join(dir, "queue.sqlite"));
    store.registerCandidate("C::t");
    const measurement = { passed: 6, failed: 4 };
    store.confirmFlaky("C::t", {
      flakeRate: measuredFlakeRate(measurement),
      category: "unknown",
      notes: `${measuredNotesLine(measurement)}\nawaiting hypothesis`,
    });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("never lets a model-written rate replace the measured one, in the notes or the flake_rate column", () => {
    const recorded = store.recordHypothesis("C::t", { category: "race", notes: "flake rate 90%: two writers race on the stock key" }).task;

    expect(recorded.flakeRate).toBe(0.4);
    const [measured, hypothesis] = (recorded.notes ?? "").split("\n");
    expect(measured).toBe("[measured] flakeRate=0.4 failed=4 of 10 runs after reset");
    expect(hypothesis).not.toContain("90");
    expect(hypothesis).toContain("two writers race");
  });

  it("keeps exactly one measured line when the incoming notes echo the old ones (a model copying the task notes)", () => {
    const echoed = store.getByTestId("C::t")!.notes ?? "";
    const recorded = store.recordHypothesis("C::t", { category: "race", notes: `${echoed}\nrace on stock` }).task;
    const lines = (recorded.notes ?? "").split("\n");
    expect(lines.filter((line) => line.startsWith("[measured]"))).toHaveLength(1);
    expect(lines[0]).toContain("flakeRate=0.4");
  });
});
