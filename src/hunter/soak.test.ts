import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TestRunner } from "../adapters/types.js";
import { EventLog, type NightShiftEvent } from "../events/EventLog.js";
import { QueueStore } from "../queue/QueueStore.js";
import { FakeHunterAgent } from "./HunterAgent.js";
import { HunterTallyStore } from "./HunterTallyStore.js";
import { runHuntLoop } from "./huntLoop.js";
import { SoakMonitor } from "./soak.js";

const MINUTE = 60_000;

describe("soak phase", () => {
  let dir: string;
  let now: number;
  let queue: QueueStore;
  let tallies: HunterTallyStore;
  let events: EventLog;
  let eventsPath: string;
  let logPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-soak-"));
    now = Date.parse("2026-12-22T00:00:00.000Z");
    queue = new QueueStore(join(dir, "queue.sqlite"));
    tallies = new HunterTallyStore(join(dir, "tallies.sqlite"));
    eventsPath = join(dir, "events.jsonl");
    logPath = join(dir, "night-shift.log");
    events = new EventLog(eventsPath, "hunter", { clock: () => new Date(now) });
  });

  afterEach(() => {
    queue.close();
    tallies.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function monitor(quietRounds: number): SoakMonitor {
    return new SoakMonitor({ queue, tallies, events, eventsPath, logPath, runId: "run-1", quietRounds, clock: () => now });
  }

  function logged(type: string): NightShiftEvent[] {
    return readFileSync(eventsPath, "utf8")
      .split("\n")
      .filter((line) => line.endsWith("}"))
      .map((line) => JSON.parse(line) as NightShiftEvent)
      .filter((e) => e.type === type);
  }

  function round(seed: number): void {
    events.write({ agent: "hunter", task: null, type: "round_finished", detail: `mode=full_suite seed=${seed} exit=0 cases=1 durationMs=5` });
  }

  it("starts only after enough quiet rounds, and ends when the Fixer has work again", () => {
    queue.registerCandidate("FooTest::a");
    const soak = monitor(2);
    soak.cycleFinished();
    queue.registerCandidate("FooTest::b");
    queue.markBroken("FooTest::b", "always fails"); // a state change: not quiet, the count starts over
    soak.cycleFinished();
    soak.cycleFinished();
    expect(soak.isSoaking).toBe(false);
    soak.cycleFinished();
    expect(soak.isSoaking).toBe(true);
    expect(logged("soak_started")).toHaveLength(1);

    queue.confirmFlaky("FooTest::a", { flakeRate: 0.1, category: "unknown", notes: "n" });
    soak.cycleFinished();
    expect(soak.isSoaking).toBe(false);
    expect(logged("soak_ended")).toHaveLength(1);
  });

  it("writes a status every 15 minutes to both logs, and says so when nothing new was found", () => {
    for (const id of ["FooTest::flaky", "FooTest::human", "FooTest::fails", "FooTest::ok"]) queue.registerCandidate(id);
    for (const id of ["FooTest::flaky", "FooTest::human"]) queue.confirmFlaky(id, { flakeRate: 0.1, category: "unknown", notes: "n" });
    queue.markFixed(queue.claimForFixing("fixer", MINUTE)!.id, "fixer");
    queue.markNeedsHuman(queue.claimForFixing("fixer", MINUTE)!.id, "fixer", "n");
    tallies.record("FooTest::fails", "failed", "boom");
    for (const task of ["FooTest::flaky", "FooTest::human"]) {
      events.write({ agent: "hunter", task, type: "flake_classified", detail: "verdict=flaky afterReset passed=9 failed=1" });
    }
    round(1);
    round(2);
    round(2); // the same seed again is a round, but not a distinct seed
    appendFileSync(eventsPath, '{"timestamp":"cut sho\n', "utf8"); // a line lost to a kill -9

    const soak = monitor(1);
    now += 10 * MINUTE;
    soak.cycleFinished();
    now += 15 * MINUTE - 1;
    soak.tick();
    expect(logged("soak_status")).toHaveLength(0);
    now += 1;
    soak.tick();
    soak.tick(); // not due again yet

    const [status, ...more] = logged("soak_status");
    expect(more).toHaveLength(0);
    expect(status!.detail).toBe(
      "rounds=3 distinctSeeds=2 candidates=2 candidatesWithFailures=1 confirmedFlaky=2 fixed=1 needs_human=1 " +
        "sinceLastFinding=25m: nothing new found in the last 15 min"
    );
    expect(readFileSync(logPath, "utf8")).toContain(`run=run-1 soak_status ${status!.detail}`);

    now += 5 * MINUTE;
    events.write({ agent: "fixer", task: "FooTest::flaky", type: "regression_detected", detail: "d" });
    now += 10 * MINUTE;
    soak.tick();
    expect(logged("soak_status")[1]!.detail).toContain("sinceLastFinding=10m: 1 new finding(s) in the last 15 min");
  });

  it("reports that there was no finding at all rather than inventing a time", () => {
    const soak = monitor(1);
    soak.cycleFinished();
    now += 15 * MINUTE;
    soak.tick();
    const [status] = logged("soak_status");
    expect(status!.detail).toContain("rounds=0 distinctSeeds=0");
    expect(status!.detail).toContain("sinceLastFinding=no finding this run: nothing new found");
  });

  it("the Hunter keeps running real rounds with a new seed each while soaking, tagged phase=soak", async () => {
    const seeds: (number | undefined)[] = [];
    const runner: TestRunner = {
      run: (options) => {
        seeds.push(options.randomOrderSeed);
        return Promise.resolve({
          exitCode: 0,
          timedOut: false,
          cases: [{ name: "a", classname: "FooTest", status: "passed" }],
          output: "",
          stderr: "",
          durationMs: 1,
          command: "fake",
        });
      },
    };
    let calls = 0;
    await runHuntLoop(
      { runner, cwd: dir, queue, tallies, agent: new FakeHunterAgent(), events, minRounds: 100, soak: monitor(2) },
      500,
      () => (calls += 1) > 5,
      0,
      0,
      { minCycleIntervalMs: 0 }
    );

    expect(seeds).toEqual([500, 501, 502, 503, 504]);
    expect(logged("round_finished").map((e) => e.detail.endsWith("phase=soak"))).toEqual([false, false, true, true, true]);
  });
});
