import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRun, generateRunId, isPastDeadline, loadRun, markRunStopped, runExists } from "./RunStore.js";

describe("generateRunId", () => {
  it("produces a filesystem- and branch-name-safe, sortable id", () => {
    const id = generateRunId(new Date("2026-12-20T18:45:12.345Z"));
    expect(id).toBe("run-20261220-184512");
    expect(id).toMatch(/^[a-z0-9-]+$/);
  });

  it("two calls a second apart produce different, correctly ordered ids", () => {
    const a = generateRunId(new Date("2026-01-01T00:00:00.000Z"));
    const b = generateRunId(new Date("2026-01-01T00:00:01.000Z"));
    expect(a < b).toBe(true);
  });
});

describe("RunStore", () => {
  let runsRoot: string;

  beforeEach(() => {
    runsRoot = mkdtempSync(join(tmpdir(), "nightshift-runstore-"));
  });

  afterEach(() => {
    rmSync(runsRoot, { recursive: true, force: true });
  });

  it("creates a run with a deadline fixed at startedAt + runHours", () => {
    const now = new Date("2026-12-20T18:00:00.000Z");
    const record = createRun(runsRoot, {
      runId: "run-1",
      runHours: 6,
      maxUsd: 5,
      baseCommit: "abc123",
      targetRepoPath: "/path/to/drop",
      fakeModel: false,
      now,
    });

    expect(record.startedAt).toBe("2026-12-20T18:00:00.000Z");
    expect(record.deadlineAt).toBe("2026-12-21T00:00:00.000Z");
    expect(record.status).toBe("running");
    expect(runExists(runsRoot, "run-1")).toBe(true);
  });

  it("refuses to create a run id that already exists", () => {
    createRun(runsRoot, { runId: "run-1", runHours: 6, maxUsd: 5, baseCommit: "abc", targetRepoPath: "/x", fakeModel: false });
    expect(() =>
      createRun(runsRoot, { runId: "run-1", runHours: 6, maxUsd: 5, baseCommit: "abc", targetRepoPath: "/x", fakeModel: false })
    ).toThrow(/already exists/);
  });

  it("loadRun reads back exactly what was written", () => {
    createRun(runsRoot, { runId: "run-1", runHours: 6, maxUsd: 5, baseCommit: "abc", targetRepoPath: "/x", fakeModel: true });
    const loaded = loadRun(runsRoot, "run-1");
    expect(loaded.fakeModel).toBe(true);
    expect(loaded.maxUsd).toBe(5);
  });

  it("loadRun throws a clear error for an unknown run id, so --resume fails loudly, not silently", () => {
    expect(() => loadRun(runsRoot, "never-existed")).toThrow(/No run record found/);
  });

  it("markRunStopped persists the status and reason, keeping every other field", () => {
    createRun(runsRoot, { runId: "run-1", runHours: 6, maxUsd: 5, baseCommit: "abc", targetRepoPath: "/x", fakeModel: false });
    const stopped = markRunStopped(runsRoot, "run-1", "deadline_reached");
    expect(stopped.status).toBe("stopped");
    expect(stopped.stopReason).toBe("deadline_reached");
    expect(loadRun(runsRoot, "run-1").status).toBe("stopped");
  });

  it("isPastDeadline is false before the deadline and true at/after it", () => {
    const record = createRun(runsRoot, {
      runId: "run-1",
      runHours: 1,
      maxUsd: 5,
      baseCommit: "abc",
      targetRepoPath: "/x",
      fakeModel: false,
      now: new Date("2026-01-01T00:00:00.000Z"),
    });

    expect(isPastDeadline(record, new Date("2026-01-01T00:59:59.000Z"))).toBe(false);
    expect(isPastDeadline(record, new Date("2026-01-01T01:00:00.000Z"))).toBe(true);
    expect(isPastDeadline(record, new Date("2026-01-01T02:00:00.000Z"))).toBe(true);
  });

  it("runExists is false for a run id that was never created", () => {
    expect(runExists(runsRoot, "nope")).toBe(false);
  });
});
