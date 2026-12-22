import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRun, generateRunId, isPastDeadline, loadRun, markRunStopped, recordActiveTime, resumeRun, runExists } from "./RunStore.js";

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

  describe("active time across a resume", () => {
    const at = (minutes: number): Date => new Date(Date.parse("2026-12-22T09:00:00.000Z") + minutes * 60_000);
    const create15MinuteRun = (): void => {
      createRun(runsRoot, { runId: "run-1", runHours: 0.25, maxUsd: 5, baseCommit: "abc", targetRepoPath: "/x", fakeModel: true, now: at(0) });
    };

    it("stopped after 5 min of a 15-min run, resumed 30 min later: still 10 min left", () => {
      create15MinuteRun();
      expect(markRunStopped(runsRoot, "run-1", "signal", at(5)).activeSeconds).toBe(300);

      const resumed = resumeRun(runsRoot, "run-1", at(35));

      expect(resumed.remainingHours * 60).toBeCloseTo(10);
      expect(resumed.activeHours * 60).toBeCloseTo(5);
      const record = loadRun(runsRoot, "run-1");
      expect(record.deadlineAt).toBe(at(45).toISOString());
      expect(record.status).toBe("running");
      expect(record.stopReason).toBeUndefined();
      expect(record.activeSeconds).toBe(300); // the 30 stopped minutes are not charged
    });

    it("after a kill (no stop recorded), only time up to the last periodic update is charged", () => {
      create15MinuteRun();
      recordActiveTime(runsRoot, "run-1", at(2));
      recordActiveTime(runsRoot, "run-1", at(4)); // killed after this one

      expect(resumeRun(runsRoot, "run-1", at(60)).record.deadlineAt).toBe(at(71).toISOString());
      expect(readdirSync(join(runsRoot, "run-1"))).toEqual(["run.json"]); // no temp file left behind
    });

    it("adds up several sessions, and stays stopped with deadline_reached once the time is used up", () => {
      create15MinuteRun();
      markRunStopped(runsRoot, "run-1", "signal", at(5));
      resumeRun(runsRoot, "run-1", at(100));
      markRunStopped(runsRoot, "run-1", "signal", at(106));
      expect(resumeRun(runsRoot, "run-1", at(200)).remainingHours * 60).toBeCloseTo(4);
      markRunStopped(runsRoot, "run-1", "deadline_reached", at(204));

      expect(resumeRun(runsRoot, "run-1", at(300)).remainingHours).toBe(0);
      const record = loadRun(runsRoot, "run-1");
      expect(record.status).toBe("stopped");
      expect(record.stopReason).toBe("deadline_reached");
      expect(record.activeSeconds).toBe(900);
    });

    it("a run.json from an older version gets its active time from the sessions in events.jsonl", () => {
      mkdirSync(join(runsRoot, "run-old"), { recursive: true });
      const old = {
        runId: "run-old", startedAt: at(0).toISOString(), deadlineAt: at(15).toISOString(), maxUsd: 5,
        baseCommit: "abc", targetRepoPath: "/x", fakeModel: true, status: "stopped", stopReason: "signal",
      };
      writeFileSync(join(runsRoot, "run-old", "run.json"), JSON.stringify(old), "utf8");
      const events = [[0, "run_started"], [3, "heartbeat"], [5, "run_stopped"], [10, "run_resumed"], [12, "run_stopped"]] as const;
      const lines = events.map(([minute, type]) => JSON.stringify({ timestamp: at(minute).toISOString(), type }));
      writeFileSync(join(runsRoot, "run-old", "events.jsonl"), `${lines.join("\n")}\n`, "utf8");

      const resumed = resumeRun(runsRoot, "run-old", at(60));

      expect(resumed.activeHours * 60).toBeCloseTo(7);
      expect(resumed.record.deadlineAt).toBe(at(68).toISOString());
    });
  });

  it("runExists is false for a run id that was never created", () => {
    expect(runExists(runsRoot, "nope")).toBe(false);
  });
});
