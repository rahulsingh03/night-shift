import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HunterTallyStore, readTestsWithFailures } from "../hunter/HunterTallyStore.js";
import { QueueStore } from "../queue/QueueStore.js";
import { fullSuiteIgnoreSet } from "./ignoreSet.js";

describe("fullSuiteIgnoreSet", () => {
  let dir: string;
  let queue: QueueStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-ignoreset-"));
    queue = new QueueStore(join(dir, "queue.sqlite"));
  });

  afterEach(() => {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("every queued test past candidate, plus the Hunter's failure history read from its own file", () => {
    for (const id of ["seen", "seen-failed", "broken", "unstable", "flaky", "fixing"]) queue.registerCandidate(id);
    queue.markBroken("broken", "n");
    queue.markUnstableEnvironment("unstable", "n");
    queue.confirmFlaky("flaky", { flakeRate: 0.1, category: "race", notes: "n" });
    queue.confirmFlaky("fixing", { flakeRate: 0.1, category: "race", notes: "n" });
    queue.claimForFixing("fixer", 60_000);

    const talliesPath = join(dir, "hunter-tallies.sqlite");
    expect(readTestsWithFailures(talliesPath)).toEqual([]); // nothing written yet: no file created either
    const tallies = new HunterTallyStore(talliesPath);
    tallies.record("seen", "passed");
    tallies.record("seen-failed", "failed", "boom");
    tallies.record("never-queued", "failed", "boom");

    expect(fullSuiteIgnoreSet(queue, () => readTestsWithFailures(talliesPath))).toEqual(["broken", "fixing", "flaky", "never-queued", "seen-failed", "unstable"]);
    tallies.close();
    expect(fullSuiteIgnoreSet(queue)).toEqual(["broken", "fixing", "flaky", "unstable"]);
  });
});
