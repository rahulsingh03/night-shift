import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { firstLines } from "./errorText.js";
import { EventLog } from "./EventLog.js";

describe("night-shift.log", () => {
  let runsRoot: string;

  beforeEach(() => {
    runsRoot = mkdtempSync(join(tmpdir(), "nightshift-human-"));
  });

  afterEach(() => {
    rmSync(runsRoot, { recursive: true, force: true });
  });

  const linesOf = (path: string): string[] => readFileSync(join(runsRoot, path), "utf8").split("\n").filter((line) => line.length > 0);

  it("shows findings, state changes, crashes, restarts and resumes, never rounds; events.jsonl keeps everything", () => {
    const shown = ["run_started", "run_resumed", "status", "flake_classified", "claimed", "retrying", "needs_human", "fixed", "worker_crashed", "worker_restarted"];
    const hidden = ["round_template", "round_finished", "cycle_started", "cycle_finished", "heartbeat", "verified", "soak_started"];
    const log = EventLog.forRun("run-1", "hunter", { runsRoot });
    for (const type of [...shown, ...hidden]) log.write({ agent: "hunter", task: null, type, detail: "d" });

    expect(linesOf("night-shift.log").map((line) => line.split(" ")[2])).toEqual(shown);
    expect(linesOf(join("run-1", "events.jsonl"))).toHaveLength(shown.length + hidden.length);
  });

  it("names the test and keeps a multi-line detail on one bounded line", () => {
    const log = EventLog.forRun("run-1", "fixer", { runsRoot, clock: () => new Date(0) });
    log.write({ agent: "fixer", task: "FooTest::a b", type: "needs_human", detail: `one\n  two\n${"x".repeat(2_000)}` });

    const [line, ...more] = linesOf("night-shift.log");
    expect(more).toEqual([]);
    expect(line).toMatch(/^1970-01-01T00:00:00\.000Z run=run-1 needs_human \[FooTest::a b\] one \| two \| x+…$/);
    expect(line!.length).toBeLessThan(800);
  });

  it("shows an infrastructure failure only where it changes a task's state (the Fixer's)", () => {
    for (const agent of ["hunter", "fixer"]) {
      EventLog.forRun("run-1", agent, { runsRoot }).write({ agent, task: "FooTest::a", type: "infrastructure_failure", detail: `from ${agent}` });
    }
    expect(linesOf("night-shift.log")).toHaveLength(1);
    expect(linesOf("night-shift.log")[0]).toContain("from fixer");
  });
});

describe("firstLines", () => {
  it("keeps the first 5 lines and says how many were dropped; shorter text is unchanged", () => {
    expect(firstLines("1\n2\n3\n4\n5\n6\n7")).toBe("1\n2\n3\n4\n5\n… [2 more lines]");
    expect(firstLines("1\n2\n3\n4\n5")).toBe("1\n2\n3\n4\n5");
  });
});
