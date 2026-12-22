import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventLog, type NightShiftEvent } from "../events/EventLog.js";
import { QueueStore } from "../queue/QueueStore.js";
import { runFixLoop } from "./fixLoop.js";
import { InfrastructureGate, type ProbeResult } from "./infrastructureGate.js";
import type { FixerStepResult } from "./regressionWatch.js";
import type { FixerContext } from "./runFixer.js";

const DOWN: ProbeResult = { ok: false, detail: "mysql: Connection refused" };
const UP: ProbeResult = { ok: true, detail: "mysql and redis answer" };
const WAITING: FixerStepResult = { outcome: "waiting_for_infrastructure", detail: "connectivity: mysql down", infrastructureKind: "connectivity" };

describe("runFixLoop", () => {
  let dir: string;
  let queue: QueueStore;
  let now: number;
  let stepTimes: number[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-fixloop-"));
    queue = new QueueStore(join(dir, "queue.sqlite"));
    now = 0;
    stepTimes = [];
  });

  afterEach(() => {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Runs the loop on a fake clock until `untilMs`; probes answer from `probe`, steps from `step`. */
  async function run(untilMs: number, step: () => FixerStepResult, probe: () => ProbeResult): Promise<void> {
    const events = new EventLog(join(dir, "events.jsonl"), "fixer", { clock: () => new Date(now) });
    const infrastructure = new InfrastructureGate(() => Promise.resolve(probe()));
    await runFixLoop({ queue, events, infrastructure } as unknown as FixerContext, () => now >= untilMs, {
      clock: () => now,
      sleep: (ms) => {
        now += ms;
        return Promise.resolve();
      },
      step: () => {
        stepTimes.push(now);
        now += 1; // a step always takes some time
        return Promise.resolve(step());
      },
    });
  }

  const waitingEvents = (): NightShiftEvent[] =>
    readFileSync(join(dir, "events.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as NightShiftEvent)
      .filter((e) => e.type === "fixer_waiting_for_infrastructure");

  it("during an outage claims nothing, backs off up to 60s, and logs the reason at most once a minute", async () => {
    const probeTimes: number[] = [];
    await run(
      10 * 60_000,
      () => WAITING,
      () => {
        probeTimes.push(now);
        return DOWN;
      }
    );

    expect(stepTimes).toEqual([0]); // no further claim while the services are down
    const gaps = probeTimes.slice(1).map((at, i) => at - probeTimes[i]!);
    expect(gaps.slice(0, 5)).toEqual([4_000, 8_000, 16_000, 32_000, 60_000]);
    expect(Math.max(...gaps)).toBe(60_000);

    const logged = waitingEvents();
    expect(logged[0]!.detail).toBe("retryInMs=2000 reason=connectivity: mysql down");
    expect(logged[1]!.detail).toContain("reason=mysql: Connection refused");
    const loggedAt = logged.map((e) => Date.parse(e.timestamp));
    expect(loggedAt.slice(1).every((at, i) => at - loggedAt[i]! >= 60_000)).toBe(true);
    expect(logged.length).toBeGreaterThan(5);
  });

  it("goes back to work once the services answer, and a success resets the backoff", async () => {
    const results: FixerStepResult[] = [WAITING, { outcome: "fixed" }, WAITING, { outcome: "fixed" }];
    let probes = 0;
    await run(
      15_000,
      () => results.shift() ?? { outcome: "no_task" },
      () => ((probes += 1) === 1 ? DOWN : UP)
    );

    // fails at 0; down at 2s; up at 6s, so it works again; after that success the next wait is 2s again
    expect(stepTimes.slice(0, 4)).toEqual([0, 6_001, 6_002, 8_003]);
  });

  it("a stop request ends a long wait within a second", async () => {
    await run(35_500, () => WAITING, () => DOWN); // in the middle of the 32s wait
    expect(now).toBeLessThanOrEqual(36_501);
  });
});

describe("InfrastructureGate", () => {
  it("calls it an outage while the services are down, and the task's own problem only on a repeat while they are up", async () => {
    let state = DOWN;
    const gate = new InfrastructureGate(() => Promise.resolve(state));
    for (let i = 0; i < 5; i += 1) expect((await gate.judge(1, "connectivity")).outage).toBe(true);

    state = UP;
    expect((await gate.judge(1, "connectivity")).outage).toBe(true); // may just have come back
    expect((await gate.judge(1, "connectivity")).outage).toBe(false);
    expect((await gate.judge(2, "connectivity")).outage).toBe(true); // judged per task
  });

  it("never blames the environment for a runner failure such as a timeout", async () => {
    const gate = new InfrastructureGate(() => Promise.reject(new Error("must not be asked")));
    expect((await gate.judge(1, "runner")).outage).toBe(false);
  });
});
