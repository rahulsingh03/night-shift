import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../events/EventLog.js";
import { QueueStore } from "../queue/QueueStore.js";
import { PestRunner } from "../testrunner/PestRunner.js";
import { FakeHunterAgent } from "./HunterAgent.js";
import { HunterTallyStore } from "./HunterTallyStore.js";
import { runHuntCycle, runHuntLoop } from "./huntLoop.js";
import type { HunterContext } from "./runHunter.js";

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
  let ctx: HunterContext;
  let queue: QueueStore;
  let tallies: HunterTallyStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-huntloop-"));
    const binary = writeFakePestBinary(dir);
    queue = new QueueStore(join(dir, "queue.sqlite"));
    tallies = new HunterTallyStore(join(dir, "tallies.sqlite"));
    ctx = {
      runner: new PestRunner({ pestBinary: binary }),
      cwd: dir,
      queue,
      tallies,
      agent: new FakeHunterAgent(),
      events: new EventLog(join(dir, "runs", "r1", "events.jsonl"), "hunter"),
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

  it("confirms a test flaky across cycles once minRounds is reached, via the fake model, no network", async () => {
    // Cycle 0: fails with a message the fake agent's keyword classifier recognizes. Cycle 1: passes.
    // At minRounds=2 that's flaky.
    const failingXml = '<testcase name="c" class="FooTest"><failure>Connection refused: redis</failure></testcase>';
    process.env.NIGHTSHIFT_TEST_JUNIT = `<testsuite>${failingXml}</testsuite>`;
    process.env.NIGHTSHIFT_TEST_EXIT = "1";
    await runHuntCycle(ctx, { baseSeed: 1000, cycleNumber: 0, isolatedRerunsPerCycle: 0 });

    process.env.NIGHTSHIFT_TEST_JUNIT = `<testsuite>${caseXml("c", "FooTest", false)}</testsuite>`;
    process.env.NIGHTSHIFT_TEST_EXIT = "0";
    await runHuntCycle(ctx, { baseSeed: 1000, cycleNumber: 1, isolatedRerunsPerCycle: 0 });

    const task = queue.getByTestId("FooTest::c");
    expect(task?.state).toBe("confirmed_flaky");
    expect(task?.category).toBe("external_service"); // the (fake) Hunter agent classified the evidence
  });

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
      0 // no isolated reruns: isolate the full-suite round's own bookkeeping from this assertion
    );

    expect(nextCycle).toBe(3);
    expect(tallies.roundsSeen("FooTest::d")).toBe(3);
  });

  it("runHuntLoop continues the seed/cycle sequence from a given startCycleNumber (a resumed run)", async () => {
    process.env.NIGHTSHIFT_TEST_JUNIT = `<testsuite>${caseXml("e", "FooTest", false)}</testsuite>`;

    let calls = 0;
    const nextCycle = await runHuntLoop(ctx, 2000, () => (calls += 1) > 1, 10);

    expect(nextCycle).toBe(11); // started at 10, ran one cycle
  });

  it("never sleeps to fill idle time: shouldStop() returning true immediately runs zero cycles", async () => {
    const nextCycle = await runHuntLoop(ctx, 2000, () => true);
    expect(nextCycle).toBe(0);
    expect(queue.listAll()).toEqual([]);
  });
});
