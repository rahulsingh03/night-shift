import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventLog, type NightShiftEvent } from "../events/EventLog.js";
import { QueueStore } from "../queue/QueueStore.js";
import { ModelKeyRejectedError } from "../supervisor/workerHalt.js";
import { PestRunner } from "../testrunner/PestRunner.js";
import { FakeHunterAgent, type HunterAgent } from "./HunterAgent.js";
import { HunterTallyStore } from "./HunterTallyStore.js";
import { runHuntCycle, runHuntLoop } from "./huntLoop.js";
import type { TestRunner } from "../adapters/types.js";
import { confirmSuspectedFlaky, type HunterContext } from "./runHunter.js";

/** Reads one run's events.jsonl back as parsed objects, in write order. */
function readEvents(eventsPath: string): NightShiftEvent[] {
  return readFileSync(eventsPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as NightShiftEvent);
}

/**
 * A fake vendor/bin/pest whose junit.xml (and exit code) comes entirely from env vars, so each
 * test controls exactly what one simulated full-suite round or isolated rerun "finds".
 */
function writeFakePestBinary(dir: string): string {
  const path = join(dir, "fake-pest.mjs");
  writeFileSync(
    path,
    [
      "#!/usr/bin/env node",
      'import { writeFileSync } from "node:fs";',
      "const args = process.argv.slice(2);",
      'const junitIdx = args.indexOf("--log-junit");',
      "writeFileSync(args[junitIdx + 1], process.env.NIGHTSHIFT_TEST_JUNIT ?? '<testsuite></testsuite>', \"utf8\");",
      "process.exit(Number(process.env.NIGHTSHIFT_TEST_EXIT ?? '0'));",
      "",
    ].join("\n"),
    "utf8"
  );
  chmodSync(path, 0o755);
  return path;
}

function caseXml(name: string, classname: string, failed: boolean): string {
  return failed
    ? `<testcase name="${name}" class="${classname}"><failure>boom</failure></testcase>`
    : `<testcase name="${name}" class="${classname}"/>`;
}

describe("runHuntCycle / runHuntLoop", () => {
  let dir: string;
  let eventsPath: string;
  let ctx: HunterContext;
  let queue: QueueStore;
  let tallies: HunterTallyStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-huntloop-"));
    const binary = writeFakePestBinary(dir);
    queue = new QueueStore(join(dir, "queue.sqlite"));
    tallies = new HunterTallyStore(join(dir, "tallies.sqlite"));
    eventsPath = join(dir, "runs", "r1", "events.jsonl");
    ctx = {
      runner: new PestRunner({ pestBinary: binary }),
      cwd: dir,
      queue,
      tallies,
      agent: new FakeHunterAgent(),
      events: new EventLog(eventsPath, "hunter"),
      minRounds: 2,
      timeoutMs: 5_000,
    };
  });

  afterEach(() => {
    queue.close();
    tallies.close();
    delete process.env.NIGHTSHIFT_TEST_JUNIT;
    delete process.env.NIGHTSHIFT_TEST_EXIT;
    rmSync(dir, { recursive: true, force: true });
  });

  it("one cycle runs a full-suite round and registers every test seen as a candidate", async () => {
    process.env.NIGHTSHIFT_TEST_JUNIT = `<testsuite>${caseXml("a", "FooTest", false)}${caseXml("b", "FooTest", true)}</testsuite>`;
    process.env.NIGHTSHIFT_TEST_EXIT = "1";

    await runHuntCycle(ctx, { baseSeed: 1000, cycleNumber: 0, isolatedRerunsPerCycle: 0 });

    expect(queue.getByTestId("FooTest::a")?.state).toBe("candidate");
    expect(queue.getByTestId("FooTest::b")?.state).toBe("candidate");
    expect(tallies.roundsSeen("FooTest::a")).toBe(1);
  });

  it("logs one event per round with only its mode, seed, test and result, never the command", async () => {
    process.env.NIGHTSHIFT_TEST_JUNIT = `<testsuite>${caseXml("a", "FooTest", false)}${caseXml("b", "FooTest", true)}</testsuite>`;
    process.env.NIGHTSHIFT_TEST_EXIT = "1";

    await runHuntCycle({ ...ctx, minRounds: 100 }, { baseSeed: 1000, cycleNumber: 0, isolatedRerunsPerCycle: 2 });

    const events = readEvents(eventsPath);
    expect(events.filter((e) => e.type.startsWith("round_")).map((e) => [e.type, e.task, e.detail])).toEqual([
      ["round_finished", null, "mode=full_suite seed=1000 result=failed passed=1 failed=1 skipped=0"],
      ["round_finished", "FooTest::a", "mode=isolated result=passed"],
      ["round_finished", "FooTest::b", "mode=isolated result=failed"],
    ]);
    expect(readFileSync(eventsPath, "utf8")).not.toContain("--log-junit");
  });

  it("regression: a relative cwd is refused before spawn and treated as an infrastructure failure, never a round", async () => {
    ctx = { ...ctx, runner: new PestRunner(), cwd: join(".work", "hunter", "backend") };

    await expect(runHuntCycle(ctx, { baseSeed: 1000, cycleNumber: 0, isolatedRerunsPerCycle: 0 })).rejects.toThrow(
      /test runner failed/
    );

    const failure = readEvents(eventsPath).find((e) => e.type === "infrastructure_failure");
    expect(failure?.detail).toContain("[spawn refused] relative path");
    expect(readEvents(eventsPath).some((e) => e.type === "round_finished")).toBe(false);
  });

  it("halts after 3 consecutive database connectivity failures, never recording a round", async () => {
    const deniedBinary = join(dir, "denied-pest.mjs");
    writeFileSync(
      deniedBinary,
      [
        "#!/usr/bin/env node",
        'import { writeFileSync } from "node:fs";',
        "const args = process.argv.slice(2);",
        'writeFileSync(args[args.indexOf("--log-junit") + 1], \'<testsuite><testcase name="t" class="FooTest"><error>x</error></testcase></testsuite>\', "utf8");',
        "console.error(\"SQLSTATE[HY000] [1045] Access denied for user 'nightshift'\");",
        "process.exit(2);",
        "",
      ].join("\n"),
      "utf8"
    );
    chmodSync(deniedBinary, 0o755);
    ctx = { ...ctx, runner: new PestRunner({ pestBinary: deniedBinary }) };

    await expect(
      runHuntLoop(ctx, 1000, () => false, 0, 0, { sleep: () => Promise.resolve(), minCycleIntervalMs: 0 })
    ).rejects.toThrow(/3 consecutive database connectivity failures/);

    const events = readEvents(eventsPath);
    expect(events.filter((e) => e.type === "infrastructure_failure")).toHaveLength(3);
    expect(events.find((e) => e.type === "infrastructure_failure")?.detail).toContain("kind=connectivity");
    expect(events.some((e) => e.type === "worker_halted")).toBe(true);
    expect(events.some((e) => e.type === "round_finished")).toBe(false);
    expect(tallies.roundsSeen("FooTest::t")).toBe(0); // never tallied as a test failure
  });

  describe("flake confirmation after a state reset", () => {
    /** Each call emits the next status for FooTest::c (the last one repeats), counted in a file. */
    function writeSequencePestBinary(statuses: readonly ("pass" | "fail")[]): string {
      const path = join(dir, "seq-pest.mjs");
      const counter = join(dir, "seq-counter");
      writeFileSync(
        path,
        [
          "#!/usr/bin/env node",
          'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
          "const args = process.argv.slice(2);",
          `const counter = ${JSON.stringify(counter)};`,
          'const n = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;',
          "writeFileSync(counter, String(n + 1));",
          `const statuses = ${JSON.stringify(statuses)};`,
          "const status = statuses[Math.min(n, statuses.length - 1)];",
          "const xml = status === 'pass'",
          "  ? '<testcase name=\"c\" class=\"FooTest\"/>'",
          "  : '<testcase name=\"c\" class=\"FooTest\"><failure>timed out talking to redis</failure></testcase>';",
          'writeFileSync(args[args.indexOf("--log-junit") + 1], `<testsuite>${xml}</testsuite>`, "utf8");',
          "process.exit(status === 'pass' ? 0 : 1);",
          "",
        ].join("\n"),
        "utf8"
      );
      chmodSync(path, 0o755);
      return path;
    }

    let resets: number;
    function confirmingContext(statuses: readonly ("pass" | "fail")[], resetOk = true): HunterContext {
      resets = 0;
      return {
        ...ctx,
        runner: new PestRunner({ pestBinary: writeSequencePestBinary(statuses) }),
        confirmationRuns: 4,
        adaptiveConfirmationRuns: 8,
        resetState: () => {
          resets += 1;
          return Promise.resolve({ ok: resetOk, detail: resetOk ? "db=nightshift_test_hunter redisDb=12" : "migrate:fresh exited 1" });
        },
      };
    }

    async function twoCycles(confirmCtx: HunterContext): Promise<void> {
      await runHuntCycle(confirmCtx, { baseSeed: 1000, cycleNumber: 0, isolatedRerunsPerCycle: 0 });
      await runHuntCycle(confirmCtx, { baseSeed: 1000, cycleNumber: 1, isolatedRerunsPerCycle: 0 });
    }

    it("confirms flaky only when it still both passes and fails after the reset, and logs the counts", async () => {
      // rounds 1-2 (full suite): fail, pass -> suspected at minRounds=2; then 4 post-reset reruns: fail, pass, fail, pass
      await twoCycles(confirmingContext(["fail", "pass", "fail", "pass", "fail", "pass"]));

      const task = queue.getByTestId("FooTest::c");
      expect(task?.state).toBe("confirmed_flaky");
      expect(task?.category).toBe("external_service"); // the (fake) Hunter agent classified the evidence
      expect(resets).toBe(1);
      // computed in code from the after-reset counts (2 failed of 4), never from model text
      expect(task?.flakeRate).toBe(0.5);
      expect(task?.notes?.split("\n")[0]).toMatch(/^\[measured\] flakeRate=0\.5 failed=2 of 4 runs after reset/);
      expect(readEvents(eventsPath).find((e) => e.type === "confirmed_flaky")?.detail).toContain("flakeRate=0.5");

      const events = readEvents(eventsPath);
      const classified = events.find((e) => e.type === "flake_classified");
      expect(classified?.detail).toBe(
        "verdict=flaky afterReset passed=2 failed=2 notRun=0 beforeReset passed=1 failed=1 reset=done"
      );
      // the reset happens before every confirmation rerun
      const resetIdx = events.findIndex((e) => e.type === "state_reset");
      const firstConfirmation = events.findIndex((e) => e.type === "round_finished" && e.detail.includes("mode=confirmation"));
      expect(resetIdx).toBeGreaterThanOrEqual(0);
      expect(resetIdx).toBeLessThan(firstConfirmation);
    });

    it("race: the Fixer claims between confirmation and hypothesis; the note is appended and the Hunter keeps running", async () => {
      let fixerClaimed = false;
      const racingAgent: HunterAgent = {
        hypothesize: async (input) => {
          // the Fixer worker wins the claim while the Hunter's model is still thinking; it starts
          // without any hypothesis (only the measured line and the placeholder are in the notes)
          const claimed = queue.claimForFixing("fixer-1", 60_000);
          fixerClaimed = claimed?.testId === input.testId && !claimed.notes?.includes("[hypothesis]");
          return { category: "race", notes: "two writers race on the stock key" };
        },
      };
      let calls = 0;
      const next = await runHuntLoop({ ...confirmingContext(["fail", "pass", "fail", "pass", "fail", "pass"]), agent: racingAgent }, 1000, () => (calls += 1) > 4, 0, 0, {
        minCycleIntervalMs: 0,
        sleep: () => Promise.resolve(),
      });

      expect(next).toBe(4); // the worker survived the race and ran every cycle
      expect(fixerClaimed).toBe(true);
      const task = queue.getByTestId("FooTest::c")!;
      expect(task.state).toBe("fixing");
      expect(task.claimedBy).toBe("fixer-1"); // the claim and lease are untouched
      const notes = (task.notes ?? "").split("\n");
      expect(notes[0]).toMatch(/^\[measured\] flakeRate=0\.5/);
      expect(notes).toContain("[hypothesis] two writers race on the stock key");
      expect(notes).not.toContain("awaiting hypothesis");
      const events = readEvents(eventsPath);
      expect(events.find((e) => e.type === "confirmed_flaky")?.detail).toContain("state=fixing");
      expect(events.some((e) => e.type === "cycle_error" || e.type === "worker_halted")).toBe(false);
      expect(events.filter((e) => e.type === "cycle_finished")).toHaveLength(4);
    });

    it("race: a task already past fixing gets hypothesis_skipped with its state, never an error", async () => {
      const lateAgent: HunterAgent = {
        hypothesize: async (input) => {
          const claimed = queue.claimForFixing("fixer-1", 60_000)!;
          queue.markNeedsHuman(claimed.id, "fixer-1", "attempt cap reached");
          return { category: "race", notes: `late hypothesis for ${input.testId}` };
        },
      };
      await twoCycles({ ...confirmingContext(["fail", "pass", "fail", "pass", "fail", "pass"]), agent: lateAgent });

      const task = queue.getByTestId("FooTest::c")!;
      expect(task.state).toBe("needs_human");
      expect(task.notes).not.toContain("late hypothesis");
      const skipped = readEvents(eventsPath).find((e) => e.type === "hypothesis_skipped");
      expect(skipped?.task).toBe("FooTest::c");
      expect(skipped?.detail).toContain("state=needs_human");
    });

    it("post-processing errors count toward the consecutive-error halt", async () => {
      const brokenAgent: HunterAgent = { hypothesize: () => Promise.reject(new Error("state machine exploded")) };
      await expect(
        runHuntLoop({ ...confirmingContext(["fail", "pass", "fail", "pass", "fail", "pass"]), agent: brokenAgent }, 1000, () => false, 0, 0, {
          minCycleIntervalMs: 0,
          sleep: () => Promise.resolve(),
          maxConsecutiveCycleErrors: 1,
        })
      ).rejects.toThrow(/halted after 1 consecutive cycle errors/);
      expect(readEvents(eventsPath).some((e) => e.type === "worker_halted")).toBe(true);
    });

    it("an unexpected post-processing error is logged as cycle_error and the loop continues", async () => {
      const brokenAgent: HunterAgent = { hypothesize: () => Promise.reject(new Error("state machine exploded")) };
      let calls = 0;
      const next = await runHuntLoop({ ...confirmingContext(["fail", "pass", "fail", "pass", "fail", "pass"]), agent: brokenAgent }, 1000, () => (calls += 1) > 3, 0, 0, {
        minCycleIntervalMs: 0,
        sleep: () => Promise.resolve(),
      });
      expect(next).toBe(3);
      const errors = readEvents(eventsPath).filter((e) => e.type === "cycle_error");
      expect(errors).toHaveLength(1);
      expect(errors[0]!.task).toBe("FooTest::c");
      expect(errors[0]!.detail).toContain("state machine exploded");
      expect(readEvents(eventsPath).some((e) => e.type === "worker_halted")).toBe(false);
    });

    it("marks unstable_environment (not flaky) when the failures disappear after the reset", async () => {
      // rounds 1-2: fail, pass -> suspected; after the reset it always passes
      await twoCycles(confirmingContext(["fail", "pass", "pass"]));

      const task = queue.getByTestId("FooTest::c");
      expect(task?.state).toBe("unstable_environment");
      expect(task?.notes).toContain("afterReset passed=8 failed=0"); // the whole adaptive budget
      expect(tallies.get("FooTest::c")).toBeNull();
      const events = readEvents(eventsPath);
      expect(events.find((e) => e.type === "flake_classified")?.detail).toMatch(/^verdict=unstable_environment afterReset passed=8 failed=0 .* adaptiveReruns=8\/8 orderCheck seeds=700000,700001,700002,700003,700004 passed=5 failed=0 notRun=0 failingSeeds=none$/);
      expect(events.some((e) => e.type === "marked_unstable_environment")).toBe(true);
      expect(events.some((e) => e.type === "confirmed_flaky")).toBe(false);
    });

    it("a failure that only reproduces in the adaptive reruns still confirms flaky, with the real counts", async () => {
      // rounds 1-2: fail, pass; the first 4 reruns pass, then pass, fail
      await twoCycles(confirmingContext(["fail", "pass", "pass", "pass", "pass", "pass", "pass", "fail"]));

      const task = queue.getByTestId("FooTest::c");
      expect(task?.state).toBe("confirmed_flaky");
      expect(task?.notes).toContain("failed=1 of 6 runs after reset");
      const events = readEvents(eventsPath);
      expect(events.find((e) => e.type === "adaptive_reruns_started")?.detail).toContain("not reproduced in 4 reruns (passed=4 failed=0");
      expect(events.find((e) => e.type === "flake_classified")?.detail).toMatch(/passed=5 failed=1 .*adaptiveReruns=6\/8$/);
    });

    it("by default gives an unreproduced failure 50 reruns alone, then 5 fixed-seed suites, before unstable_environment", async () => {
      let reruns = 0;
      const seeds: number[] = [];
      const runner: TestRunner = {
        run: (options) => {
          if (options.randomOrderSeed === undefined) reruns += 1;
          else seeds.push(options.randomOrderSeed);
          return Promise.resolve({
            exitCode: 0,
            timedOut: false,
            cases: [{ name: "c", classname: "FooTest", status: "passed" }],
            output: "",
            stderr: "",
            durationMs: 1,
            command: "fake",
          });
        },
      };
      queue.registerCandidate("FooTest::c");
      tallies.record("FooTest::c", "failed", "once");
      expect(await confirmSuspectedFlaky({ ...ctx, runner }, "FooTest::c")).toBe("unstable_environment");
      expect(reruns).toBe(50);
      expect(seeds).toEqual([700_000, 700_001, 700_002, 700_003, 700_004]);
    });

    it("a test that passes alone but fails in some fixed-seed suites is order_dependent, and is enqueued", async () => {
      const runner: TestRunner = {
        run: ({ randomOrderSeed }) => {
          const status = randomOrderSeed === 700_001 || randomOrderSeed === 700_003 ? ("failed" as const) : ("passed" as const);
          return Promise.resolve({
            exitCode: status === "passed" ? 0 : 1,
            timedOut: false,
            cases: [{ name: "c", classname: "FooTest", status, message: "currency is EUR" }],
            output: "",
            stderr: "",
            durationMs: 1,
            command: "fake",
          });
        },
      };
      queue.registerCandidate("FooTest::c");
      tallies.record("FooTest::c", "failed", "once");

      expect(await confirmSuspectedFlaky({ ...ctx, runner, confirmationRuns: 4, adaptiveConfirmationRuns: 6 }, "FooTest::c")).toBe("order_dependent");

      const events = readEvents(eventsPath);
      expect(events.find((e) => e.type === "flake_classified")?.detail).toMatch(
        /^verdict=order_dependent afterReset passed=6 failed=0 .* orderCheck seeds=700000,700001,700002,700003,700004 passed=3 failed=2 notRun=0 failingSeeds=700001,700003$/
      );
      expect(events.some((e) => e.detail === "mode=order_check seed=700001 result=failed")).toBe(true);
      // the measured category survives whatever the model thinks
      queue.recordHypothesis("FooTest::c", { category: "race", notes: "a race" });
      const claimed = queue.claimForFixing("fixer-1", 60_000);
      expect(claimed).toMatchObject({ testId: "FooTest::c", category: "order_dependent", flakeRate: 0.4 });
    });

    it("a failed reset is an infrastructure failure: nothing is confirmed, the test stays a candidate", async () => {
      const confirmCtx = confirmingContext(["fail", "pass", "fail", "pass"], false);
      await runHuntCycle(confirmCtx, { baseSeed: 1000, cycleNumber: 0, isolatedRerunsPerCycle: 0 });

      await expect(runHuntCycle(confirmCtx, { baseSeed: 1000, cycleNumber: 1, isolatedRerunsPerCycle: 0 })).rejects.toThrow(
        /test runner failed/
      );

      expect(queue.getByTestId("FooTest::c")?.state).toBe("candidate");
      const infra = readEvents(eventsPath).find((e) => e.type === "infrastructure_failure");
      expect(infra?.detail).toContain("mode=state_reset");
      expect(infra?.detail).toContain("migrate:fresh exited 1");
    });
  });

  it.each([
    ["timeouts of one test", { exitCode: -1, timedOut: true, output: "" }],
    ["connectivity failures with a working full-suite run in between", { exitCode: 1, timedOut: false, output: "Connection refused" }],
  ])("%s never add up to a halt", async (_name, isolated) => {
    const base = { stderr: "", durationMs: 1, command: "fake" };
    const runner: TestRunner = {
      run: (options) =>
        Promise.resolve(
          options.filter === undefined
            ? { ...base, exitCode: 0, timedOut: false, output: "", cases: [{ name: "a", classname: "FooTest", status: "passed" as const }] }
            : { ...base, ...isolated, cases: [] }
        ),
    };
    let calls = 0;
    const next = await runHuntLoop({ ...ctx, runner, minRounds: 100 }, 1000, () => (calls += 1) > 7, 0, 1, {
      minCycleIntervalMs: 0,
      sleep: () => Promise.resolve(),
    });
    expect(next).toBe(7);
    const events = readEvents(eventsPath);
    expect(events.filter((e) => e.type === "infrastructure_failure")).toHaveLength(7);
    expect(events.some((e) => e.type === "worker_halted")).toBe(false);
  });

  it("a cycle that throws an unexpected (non-infrastructure) error never kills the worker until 5 in a row", async () => {
    const queueError = new Error("Cannot move FooTest::x from fixing to broken");
    let throwsLeft = 4;
    const flakyQueue = new Proxy(queue, {
      get(target, prop, receiver) {
        if (prop === "getByTestId" && throwsLeft > 0) {
          return () => {
            throwsLeft -= 1;
            throw queueError;
          };
        }
        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    process.env.NIGHTSHIFT_TEST_JUNIT = `<testsuite>${caseXml("x", "FooTest", false)}</testsuite>`;
    let calls = 0;
    const next = await runHuntLoop({ ...ctx, queue: flakyQueue, minRounds: 100 }, 2000, () => (calls += 1) > 6, 0, 0, {
      minCycleIntervalMs: 0,
      sleep: () => Promise.resolve(),
    });
    expect(next).toBe(6); // 4 errors, then a real cycle resets the streak, and it keeps going
    expect(readEvents(eventsPath).filter((e) => e.type === "cycle_error")).toHaveLength(4);

    throwsLeft = Number.POSITIVE_INFINITY;
    await expect(
      runHuntLoop({ ...ctx, queue: flakyQueue, minRounds: 100 }, 2000, () => false, 0, 0, { minCycleIntervalMs: 0, sleep: () => Promise.resolve() })
    ).rejects.toThrow(/halted after 5 consecutive cycle errors/);
    expect(readEvents(eventsPath).some((e) => e.type === "worker_halted")).toBe(true);
  }, 30_000);

  it("runHuntLoop runs cycles until shouldStop() says to, and returns the next cycle number", async () => {
    // High minRounds so this test's own ignore/flaky classification never fires mid-run and
    // deletes the tally this test is asserting on; the point here is the loop's own bookkeeping.
    const loopCtx = { ...ctx, minRounds: 100 };
    process.env.NIGHTSHIFT_TEST_JUNIT = `<testsuite>${caseXml("d", "FooTest", false)}</testsuite>`;

    let calls = 0;
    const nextCycle = await runHuntLoop(
      loopCtx,
      2000,
      () => {
        calls += 1;
        return calls > 3; // stop after 3 cycles have run
      },
      0,
      0, // no isolated reruns: isolate the full-suite round's own bookkeeping from this assertion
      { minCycleIntervalMs: 0 } // real cycles here are near-instant; no need for the 1s floor in a unit test
    );

    expect(nextCycle).toBe(3);
    expect(tallies.roundsSeen("FooTest::d")).toBe(3);
  });

  it("runHuntLoop continues the seed/cycle sequence from a given startCycleNumber (a resumed run)", async () => {
    process.env.NIGHTSHIFT_TEST_JUNIT = `<testsuite>${caseXml("e", "FooTest", false)}</testsuite>`;

    let calls = 0;
    const nextCycle = await runHuntLoop(ctx, 2000, () => (calls += 1) > 1, 10, undefined, { minCycleIntervalMs: 0 });

    expect(nextCycle).toBe(11); // started at 10, ran one cycle
  });

  it("never sleeps to fill idle time: shouldStop() returning true immediately runs zero cycles", async () => {
    const nextCycle = await runHuntLoop(ctx, 2000, () => true);
    expect(nextCycle).toBe(0);
    expect(queue.listAll()).toEqual([]);
  });

  it("floors the gap between cycles at minCycleIntervalMs, even when cycles are near-instant", async () => {
    process.env.NIGHTSHIFT_TEST_JUNIT = `<testsuite>${caseXml("floor", "FooTest", false)}</testsuite>`;
    process.env.NIGHTSHIFT_TEST_EXIT = "0";

    const sleeps: number[] = [];
    let calls = 0;
    // sleep is faked (no real wait) so the assertion is on *what* the loop asked to sleep, not on
    // real elapsed wall-clock time; minCycleIntervalMs is left at its 1000ms default on purpose.
    await runHuntLoop(ctx, 2000, () => (calls += 1) > 2, 0, 0, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(sleeps).toHaveLength(2); // one floor-sleep per completed cycle
    for (const ms of sleeps) expect(ms).toBeGreaterThan(900); // close to 1000ms, allowing real elapsed jitter
  });

  it(
    "a persistently failing runner does not hot-loop: exponential backoff, then a worker_halted " +
      "event and a halt after 5 consecutive infrastructure failures, with no round ever recorded",
    async () => {
      process.env.NIGHTSHIFT_TEST_JUNIT = "<testsuite></testsuite>"; // zero cases: an infrastructure failure, never a round
      process.env.NIGHTSHIFT_TEST_EXIT = "0";

      const sleeps: number[] = [];
      await expect(
        runHuntLoop(ctx, 2000, () => false /* would otherwise run forever */, 0, 0, {
          minCycleIntervalMs: 0,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        })
      ).rejects.toThrow(/halted after 5 consecutive infrastructure failures/);

      // exponential backoff before each of failures 2-5; the 5th failure halts instead of sleeping again.
      expect(sleeps).toEqual([1_000, 2_000, 4_000, 8_000]);

      // an infrastructure failure is never fed to classify()'s round tally or the queue.
      expect(queue.listAll()).toEqual([]);
      expect(tallies.listAll()).toEqual([]);

      const events = readEvents(eventsPath);
      const infraFailures = events.filter((e) => e.type === "infrastructure_failure");
      expect(infraFailures).toHaveLength(5); // logged once per failed cycle, never flooding beyond that
      for (const event of infraFailures) {
        expect(event.detail).toContain("mode=full_suite seed=");
        expect(event.detail).not.toContain("command=");
        expect(event.detail).toContain(`cwd=${dir}`);
        expect(event.detail).toContain("exit=");
      }
      const halted = events.filter((e) => e.type === "worker_halted");
      expect(halted).toHaveLength(1);
      expect(halted[0]?.detail).toContain("5 consecutive infrastructure failures");
      // never logged as an ordinary test round, which the hot loop previously did every single time
      expect(events.some((e) => e.type === "round_finished")).toBe(false);
    }
  );

  it("a rejected model key halts at the first one: one worker_halted event, no retry, no cycle_error", async () => {
    let calls = 0;
    const runner = {
      run: () => {
        calls += 1;
        return Promise.reject(new ModelKeyRejectedError("check OPENAI_API_KEY", "provider said no"));
      },
    };
    await expect(runHuntLoop({ ...ctx, runner }, 2000, () => false, 0, 0, { sleep: () => Promise.resolve() })).rejects.toThrow(ModelKeyRejectedError);
    expect(calls).toBe(1);
    const events = readEvents(eventsPath);
    expect(events.filter((e) => e.type === "worker_halted").map((e) => e.detail)).toEqual(["check OPENAI_API_KEY; lastError=provider said no"]);
    expect(events.some((e) => e.type === "cycle_error")).toBe(false);
  });

  it("a real pass between infrastructure failures resets the consecutive-failure counter (never halts on non-consecutive failures)", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const shouldStop = (): boolean => {
      calls += 1;
      // cycle 0: infra failure. cycle 1: a real pass (must reset the counter). cycle 2: infra
      // failure again -- without the reset, this would be the 2nd consecutive failure of
      // maxConsecutiveInfraFailures=2 below and halt; with the reset, it must not.
      if (calls === 1) process.env.NIGHTSHIFT_TEST_JUNIT = "<testsuite></testsuite>";
      else if (calls === 2) process.env.NIGHTSHIFT_TEST_JUNIT = `<testsuite>${caseXml("g", "FooTest", false)}</testsuite>`;
      else if (calls === 3) process.env.NIGHTSHIFT_TEST_JUNIT = "<testsuite></testsuite>";
      return calls > 3;
    };

    const nextCycle = await runHuntLoop(ctx, 2000, shouldStop, 0, 0, {
      minCycleIntervalMs: 0,
      maxConsecutiveInfraFailures: 2,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(nextCycle).toBe(3); // ran all 3 cycles; never halted
    // each isolated failure backs off as if it were the first (1000ms), never compounding into 2000ms+
    expect(sleeps).toEqual([1_000, 1_000]);
  });
});
