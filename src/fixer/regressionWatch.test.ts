import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventLog, type NightShiftEvent } from "../events/EventLog.js";
import { QueueStore } from "../queue/QueueStore.js";
import type { RunTestsOptions, TestCaseResult, TestRunResult } from "../testrunner/types.js";
import { commitAll, createFixBranch, fixBranchName } from "../workspace/gitOps.js";
import { FakeFixerAgent } from "./FixerAgent.js";
import { recheckOneFix, runFixerStep } from "./regressionWatch.js";
import type { FixerContext } from "./runFixer.js";

function git(args: readonly string[], cwd: string): string {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const MINUTE = 60_000;
const TEST_ID = "FooTest::it is flaky";
const OTHER_ID = "BarTest::other";

function result(cases: readonly TestCaseResult[], output = ""): TestRunResult {
  const failed = cases.length === 0 || cases.some((c) => c.status === "failed");
  return { exitCode: failed ? 1 : 0, timedOut: false, cases, output, stderr: output, durationMs: 1, command: "fake" };
}

const foo = (status: "passed" | "failed"): TestCaseResult => ({ classname: "FooTest", name: "it is flaky", status });
const failing = (name: string): TestCaseResult => ({ classname: "BarTest", name, status: "failed" });

describe("regression watch", () => {
  let root: string;
  let repo: string;
  let baseCommit: string;
  let fixCommit: string;
  let now: number;
  let queue: QueueStore;
  let events: EventLog;
  let runs: { head: string; isolated: boolean }[];
  let respond: (options: RunTestsOptions) => TestRunResult;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-regression-"));
    repo = join(root, "repo");
    mkdirSync(join(repo, "tests"), { recursive: true });
    git(["init", "-q"], repo);
    writeFileSync(join(repo, "tests", "FooTest.php"), "<?php\n", "utf8");
    git(["add", "."], repo);
    git(["-c", "user.email=t@t.local", "-c", "user.name=T", "commit", "-q", "-m", "initial"], repo);
    baseCommit = git(["rev-parse", "HEAD"], repo);

    // A committed fix. Like a real one, `git add -A` also picked up a generated, untracked file.
    createFixBranch(repo, TEST_ID);
    writeFileSync(join(repo, "tests", "FooTest.php"), "<?php // fixed\n", "utf8");
    writeFileSync(join(repo, "phpunit.nightshift.xml"), "<phpunit/>\n", "utf8");
    commitAll(repo, "fix");
    fixCommit = git(["rev-parse", "HEAD"], repo);
    git(["checkout", "-q", "--detach", baseCommit], repo);
    writeFileSync(join(repo, "phpunit.nightshift.xml"), "<phpunit>untracked, in the way</phpunit>\n", "utf8");

    now = Date.parse("2026-12-22T00:00:00.000Z");
    queue = new QueueStore(join(root, "queue.sqlite"), { clock: () => new Date(now) });
    events = new EventLog(join(root, "events.jsonl"), "fixer");
    queue.registerCandidate(TEST_ID);
    queue.confirmFlaky(TEST_ID, { flakeRate: 0.3, category: "race", notes: "[measured] flakeRate=0.3" });
    queue.markFixed(queue.claimForFixing("fixer", MINUTE)!.id, "fixer");
    runs = [];
    respond = () => result([foo("passed")]);
  });

  afterEach(() => {
    queue.close();
    rmSync(root, { recursive: true, force: true });
  });

  function context(): FixerContext {
    return {
      worktreePath: repo,
      appPath: repo,
      appSubdir: "",
      baseCommit,
      queue,
      runner: {
        run: (options) => {
          runs.push({ head: git(["rev-parse", "HEAD"], repo), isolated: options.filter !== undefined });
          return Promise.resolve(respond(options));
        },
      },
      agent: new FakeFixerAgent(),
      events,
      workerId: "fixer",
      leaseMs: MINUTE,
      psr4Mappings: [{ prefix: "", path: "tests/" }],
      verifierOptions: { isolatedRuns: 1, fullSuiteRuns: 1 },
    };
  }

  function logged(type: string): NightShiftEvent[] {
    return readFileSync(join(root, "events.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as NightShiftEvent)
      .filter((e) => e.type === type);
  }

  function addConfirmedTask(): void {
    queue.registerCandidate(OTHER_ID);
    queue.confirmFlaky(OTHER_ID, { flakeRate: 0.1, category: "race", notes: "n" });
  }

  it("re-verifies a fix every 30 minutes: 20 isolated + 3 full-suite runs on its own branch, then back to the base commit", async () => {
    now += 30 * MINUTE - 1;
    expect((await recheckOneFix(context())).outcome).toBe("no_task");
    expect(runs).toHaveLength(0);

    now += 1;
    expect((await recheckOneFix(context())).outcome).toBe("fix_holds");
    expect(runs.filter((r) => r.isolated)).toHaveLength(20);
    expect(runs.filter((r) => !r.isolated)).toHaveLength(3);
    expect(new Set(runs.map((r) => r.head))).toEqual(new Set([fixCommit]));
    expect(git(["rev-parse", "HEAD"], repo)).toBe(baseCommit);
    expect(git(["rev-parse", fixBranchName(TEST_ID)], repo)).toBe(fixCommit); // the branch itself is untouched
    expect(queue.getByTestId(TEST_ID)?.state).toBe("fixed");
    expect(logged("regression_check_finished")[0]!.detail).toContain("holds=true isolated=20/20 fullSuite=3/3");

    expect((await recheckOneFix(context())).outcome).toBe("no_task"); // not due again
    now += 30 * MINUTE;
    expect((await recheckOneFix(context())).outcome).toBe("fix_holds");
  });

  it("a fix that no longer holds is logged as regression_detected and moved to needs_human, keeping its notes", async () => {
    respond = () => result([foo(runs.length === 5 ? "failed" : "passed")]);
    now += 30 * MINUTE;

    expect((await recheckOneFix(context())).outcome).toBe("regressed");

    const task = queue.getByTestId(TEST_ID)!;
    expect(task.state).toBe("needs_human");
    expect(task.notes).toMatch(/^\[measured\] flakeRate=0\.3\n\[regression\] .*isolated=4\/5/);
    expect(logged("regression_detected")[0]!.task).toBe(TEST_ID);
    // reconcile looks for needs_human; it points to the first event instead of repeating the error
    expect(logged("needs_human").map((e) => e.detail)).toEqual([
      `fix no longer holds; error text in the regression_detected event at ${logged("regression_detected")[0]!.timestamp}`,
    ]);
    expect(git(["rev-parse", "HEAD"], repo)).toBe(baseCommit);
  });

  it("does not blame the fix for another test already known to be flaky, but does for an unknown failure", async () => {
    respond = (options) => result(options.filter ? [foo("passed")] : [foo("passed"), failing("other")]);
    queue.registerCandidate(OTHER_ID);
    queue.markUnstableEnvironment(OTHER_ID, "n");
    now += 30 * MINUTE;
    expect((await recheckOneFix(context())).outcome).toBe("fix_holds");
    expect(logged("regression_check_finished")[0]!.detail).toContain(`targetPassed=3/3 targetRuns=[passed,passed,passed] ignoredFlaky=1 ${JSON.stringify([OTHER_ID])}`);

    respond = (options) => result(options.filter ? [foo("passed")] : [foo("passed"), failing("unknown")]);
    now += 30 * MINUTE;
    expect((await recheckOneFix(context())).outcome).toBe("regressed");
  });

  it("never checks while a task is being fixed", async () => {
    addConfirmedTask();
    now += 60 * MINUTE;
    queue.claimForFixing("fixer", 10 * MINUTE);

    expect((await runFixerStep(context())).outcome).toBe("no_task");
    expect(runs).toHaveLength(0);
    expect(queue.getByTestId(OTHER_ID)?.state).toBe("fixing");
  });

  it("works on a waiting task before checking an old fix, even an overdue one", async () => {
    addConfirmedTask();
    now += 60 * MINUTE;

    const step = await runFixerStep(context());

    expect(step.testId).toBe(OTHER_ID);
    expect(logged("claimed")).toHaveLength(1);
    expect(logged("regression_check_started")).toHaveLength(0);
  });

  it("an infrastructure failure is not a regression: the task stays fixed and is checked again next interval", async () => {
    respond = () => result([], "SQLSTATE[HY000] [2002] Connection refused");
    now += 30 * MINUTE;

    const step = await recheckOneFix(context());

    expect(step).toMatchObject({ outcome: "infrastructure_failure", infrastructureKind: "connectivity" });
    expect(queue.getByTestId(TEST_ID)?.state).toBe("fixed");
    expect(logged("regression_check_finished")).toHaveLength(0);
    expect(queue.nextFixedDueForCheck(30 * MINUTE)).toBeNull();
    now += 30 * MINUTE;
    expect(queue.nextFixedDueForCheck(30 * MINUTE)?.testId).toBe(TEST_ID);
  });

  it("skips a fix whose branch was deleted, and tries again only at the next interval", async () => {
    git(["branch", "-D", fixBranchName(TEST_ID)], repo);
    now += 30 * MINUTE;
    expect((await recheckOneFix(context())).outcome).toBe("check_skipped");
    expect((await recheckOneFix(context())).outcome).toBe("no_task");
    expect(queue.getByTestId(TEST_ID)?.state).toBe("fixed");
  });
});
