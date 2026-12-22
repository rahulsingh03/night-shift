import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TestRunner } from "../adapters/types.js";
import type { RunTestsOptions, TestCaseResult, TestRunResult } from "../testrunner/types.js";
import { ensureSuiteBaseline } from "./baseline.js";
import { Verifier } from "./Verifier.js";

const TARGET = "FooTest::it is flaky";

function caseFor(id: string, status: TestCaseResult["status"]): TestCaseResult {
  const [classname, name] = id.split("::") as [string, string];
  return { classname, name, status };
}

/** A scripted runner: full-suite runs return the next scripted set of failing tests; --filter runs pass. */
class ScriptedRunner implements TestRunner {
  readonly calls: RunTestsOptions[] = [];
  constructor(
    private readonly fullSuiteFailures: readonly (readonly string[])[],
    private readonly allTests: readonly string[] = [TARGET, "Env::needs kafka", "Env::needs s3", "Other::fine"],
    private readonly infra = false
  ) {}

  run(options: RunTestsOptions): Promise<TestRunResult> {
    this.calls.push(options);
    if (this.infra) {
      return Promise.resolve({ exitCode: -1, timedOut: false, cases: [], output: "", stderr: "boom", durationMs: 0, command: "pest" });
    }
    if (options.filter) {
      return Promise.resolve({ exitCode: 0, timedOut: false, cases: [caseFor(TARGET, "passed")], output: "", stderr: "", durationMs: 0, command: "pest" });
    }
    const fullRuns = this.calls.filter((c) => !c.filter).length;
    const failing = new Set(this.fullSuiteFailures[Math.min(fullRuns - 1, this.fullSuiteFailures.length - 1)] ?? []);
    const cases = this.allTests.map((id) => caseFor(id, failing.has(id) ? "failed" : "passed"));
    return Promise.resolve({ exitCode: failing.size > 0 ? 1 : 0, timedOut: false, cases, output: "", stderr: "", durationMs: 0, command: "pest" });
  }
}

describe("ensureSuiteBaseline", () => {
  let dir: string;
  let cachePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-baseline-"));
    cachePath = join(dir, "runs", "r1", "fixer-baseline.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs the full suite 3 times with different seeds and keeps only tests failing in all of them", async () => {
    const runner = new ScriptedRunner([
      ["Env::needs kafka", "Env::needs s3", TARGET],
      ["Env::needs kafka", "Env::needs s3"],
      ["Env::needs kafka", "Env::needs s3", "Other::fine"],
    ]);

    const outcome = await ensureSuiteBaseline({ runner, cwd: dir, baseCommit: "abc", cachePath });

    expect(outcome.ok && outcome.baseline.knownBroken).toEqual(["Env::needs kafka", "Env::needs s3"]);
    const seeds = runner.calls.map((c) => c.randomOrderSeed);
    expect(seeds).toHaveLength(3);
    expect(new Set(seeds).size).toBe(3);
    expect(runner.calls.every((c) => c.filter === undefined)).toBe(true);
  });

  it("caches per run: a second call reuses the cache without running anything; another commit recomputes", async () => {
    await ensureSuiteBaseline({ runner: new ScriptedRunner([["Env::needs kafka"]]), cwd: dir, baseCommit: "abc", cachePath });
    expect(JSON.parse(readFileSync(cachePath, "utf8")).knownBroken).toEqual(["Env::needs kafka"]);

    const second = new ScriptedRunner([[]]);
    const reused = await ensureSuiteBaseline({ runner: second, cwd: dir, baseCommit: "abc", cachePath });
    expect(reused.ok && reused.cached).toBe(true);
    expect(second.calls).toHaveLength(0);

    const otherCommit = new ScriptedRunner([[]]);
    const recomputed = await ensureSuiteBaseline({ runner: otherCommit, cwd: dir, baseCommit: "def", cachePath });
    expect(recomputed.ok && recomputed.cached).toBe(false);
    expect(otherCommit.calls).toHaveLength(3);
  });

  it("an infrastructure failure aborts the baseline and caches nothing", async () => {
    const outcome = await ensureSuiteBaseline({ runner: new ScriptedRunner([[]], undefined, true), cwd: dir, baseCommit: "abc", cachePath });
    expect(outcome.ok).toBe(false);
    expect(existsSync(cachePath)).toBe(false);
  });
});

describe("Verifier full-suite stage with a known_broken baseline", () => {
  const before = "<?php\nit('it is flaky', function () {\n    expect(true)->toBeTrue();\n});\n";
  const after = before.replace("toBeTrue();", "toBeTrue(); // fixed");
  const knownBroken = ["Env::needs kafka", "Env::needs s3"];

  it("passes when the only full-suite failures are known_broken, and reports them as excluded", async () => {
    const runner = new ScriptedRunner([knownBroken]);
    const verdict = await new Verifier({ runner, cwd: "/x", isolatedRuns: 2, fullSuiteRuns: 2, knownBroken }).verify(TARGET, before, after);

    expect(verdict.ok).toBe(true);
    expect(verdict.fullSuitePasses).toBe(2);
    expect(verdict.knownBrokenExcluded).toEqual(knownBroken);
  });

  it("fails on a failure outside known_broken, naming it", async () => {
    const runner = new ScriptedRunner([[...knownBroken, "Other::fine"]]);
    const verdict = await new Verifier({ runner, cwd: "/x", isolatedRuns: 1, fullSuiteRuns: 2, knownBroken }).verify(TARGET, before, after);

    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toBe("new_failure_outside_history");
    expect(verdict.detail).toContain("1 test(s) with no failure history in this run failed: Other::fine");
  });

  it("never excludes the test being fixed, even if it is listed as known_broken", async () => {
    const runner = new ScriptedRunner([[TARGET]]);
    const verdict = await new Verifier({ runner, cwd: "/x", isolatedRuns: 1, fullSuiteRuns: 1, knownBroken: [TARGET] }).verify(TARGET, before, after);

    expect(verdict).toMatchObject({ ok: false, reason: "full_suite_run_failed", knownBrokenExcluded: [], targetResults: ["failed"] });
    expect(verdict.detail).toContain("the target failed");
  });

  it.each([
    ["with a baseline", { knownBroken }],
    ["without one", {}],
  ])("ignores other known-flaky tests, reporting only the ones that failed (%s)", async (_name, baseline) => {
    const runner = new ScriptedRunner([["Other::fine"], []]);
    const ignoredFlaky = (): string[] => ["Other::fine", "Other::did not fail"];
    const verdict = await new Verifier({ runner, cwd: "/x", isolatedRuns: 1, fullSuiteRuns: 2, ignoredFlaky, ...baseline }).verify(TARGET, before, after);

    expect(verdict).toMatchObject({ ok: true, fullSuitePasses: 2, ignoredFlaky: ["Other::fine"], knownBrokenExcluded: [] });
  });

  it("never ignores the test being fixed, nor a failure that is not on the list", async () => {
    for (const [failure, reason, text] of [
      [TARGET, "full_suite_run_failed", "the target failed"],
      ["Env::needs s3", "new_failure_outside_history", "1 test(s) with no failure history in this run failed: Env::needs s3"],
    ] as const) {
      const runner = new ScriptedRunner([["Other::fine", failure]]);
      const ignoredFlaky = (): string[] => [TARGET, "Other::fine"];
      const verdict = await new Verifier({ runner, cwd: "/x", isolatedRuns: 1, fullSuiteRuns: 1, knownBroken: [], ignoredFlaky }).verify(TARGET, before, after);

      expect(verdict).toMatchObject({ ok: false, reason, ignoredFlaky: ["Other::fine"] });
      expect(verdict.detail).toContain(text);
    }
  });

  it("uses the queue as it is at each run, and still reports a known_broken test as known_broken", async () => {
    const runner = new ScriptedRunner([[], ["Env::needs s3", "Other::fine"]]);
    // confirmed flaky only while the fix is being verified
    const ignoredFlaky = (): string[] => (runner.calls.length >= 3 ? ["Other::fine", "Env::needs s3"] : []);
    const verdict = await new Verifier({ runner, cwd: "/x", isolatedRuns: 1, fullSuiteRuns: 2, knownBroken, ignoredFlaky }).verify(TARGET, before, after);

    expect(verdict).toMatchObject({ ok: true, ignoredFlaky: ["Other::fine"], knownBrokenExcluded: ["Env::needs s3"] });
  });

  it("without a baseline or a history, every other failure is new", async () => {
    const runner = new ScriptedRunner([knownBroken]);
    const verdict = await new Verifier({ runner, cwd: "/x", isolatedRuns: 1, fullSuiteRuns: 1 }).verify(TARGET, before, after);

    expect(verdict).toMatchObject({ ok: false, reason: "new_failure_outside_history" });
    expect(verdict.detail).toContain("Env::needs kafka, Env::needs s3");
  });

  it("without a baseline, a failing exit code with no failing test still fails the run", async () => {
    const runner: TestRunner = {
      run: (options) => Promise.resolve({ exitCode: 255, timedOut: false, cases: [caseFor(TARGET, "passed")], output: "", stderr: "", durationMs: 0, command: options.filter ? "iso" : "full" }),
    };
    const verdict = await new Verifier({ runner, cwd: "/x", isolatedRuns: 1, fullSuiteRuns: 1 }).verify(TARGET, before, after);
    expect(verdict).toMatchObject({ ok: false, reason: "full_suite_run_failed", targetResults: ["passed"] });
    expect(verdict.detail).toContain("exited 255 with no failing test");
  });
});

describe("Verifier: a target run that errored or did not run is retried once; a failure is not", () => {
  const before = "<?php\nit('it is flaky', function () {\n    expect(true)->toBeTrue();\n});\n";
  type Status = TestCaseResult["status"] | null; // null: the target is not in the run
  /** Plays back the target's status per call of each kind; the last one repeats. */
  function runnerOf(isolated: readonly Status[], full: readonly Status[]): TestRunner & { calls: RunTestsOptions[] } {
    const calls: RunTestsOptions[] = [];
    return {
      calls,
      run: (options) => {
        calls.push(options);
        const list = options.filter ? isolated : full;
        const n = calls.filter((c) => Boolean(c.filter) === Boolean(options.filter)).length - 1;
        const status = list[Math.min(n, list.length - 1)] ?? null;
        const cases = [caseFor("Other::fine", "passed"), ...(status === null ? [] : [caseFor(TARGET, status)])];
        return Promise.resolve({ exitCode: status === "passed" ? 0 : 1, timedOut: false, cases, output: "", stderr: "", durationMs: 0, command: "pest" });
      },
    };
  }
  const verify = (runner: TestRunner) => new Verifier({ runner, cwd: "/x", isolatedRuns: 1, fullSuiteRuns: 1 }).verify(TARGET, before, before);

  it.each([
    [["error", "passed"], { ok: true, targetRetries: 1 }, 2],
    [[null, "passed"], { ok: true, targetRetries: 1 }, 2],
    [["error", "error"], { ok: false, reason: "target_errored", targetRetries: 1 }, 2],
    [["error", "failed"], { ok: false, reason: "isolated_run_failed", targetRetries: 1 }, 2],
    [[null, null], { ok: false, reason: "test_not_found", targetRetries: 1 }, 2],
    [["failed"], { ok: false, reason: "isolated_run_failed", targetRetries: 0 }, 1],
  ] as const)("isolated %j", async (isolated, expected, isolatedCalls) => {
    const runner = runnerOf(isolated, ["passed"]);
    expect(await verify(runner)).toMatchObject(expected);
    expect(runner.calls.filter((c) => c.filter).length).toBe(isolatedCalls);
  });

  it.each([
    [[null, "passed"], { ok: true, targetPasses: 1, targetResults: ["missing>passed"], targetRetries: 1 }],
    [["error", "passed"], { ok: true, targetPasses: 1, targetResults: ["error>passed"], targetRetries: 1 }],
    [["error", "error"], { ok: false, reason: "target_errored", targetPasses: 0, targetResults: ["error>error"] }],
    [["error", "failed"], { ok: false, reason: "full_suite_run_failed", targetResults: ["error>failed"] }],
    [["failed"], { ok: false, reason: "full_suite_run_failed", targetResults: ["failed"], targetRetries: 0 }],
  ] as const)("full suite %j, the retry on the same seed", async (full, expected) => {
    const runner = runnerOf(["passed"], full);
    expect(await verify(runner)).toMatchObject(expected);
    const seeds = runner.calls.filter((c) => !c.filter).map((c) => c.randomOrderSeed);
    expect(new Set(seeds).size).toBe(1);
    expect(seeds).toHaveLength(full.length);
  });
});

describe("Verifier full-suite gate: the target judged alone, other failures by history", () => {
  const before = "<?php\nit('it is flaky', function () {\n    expect(true)->toBeTrue();\n});\n";
  const after = before.replace("toBeTrue();", "toBeTrue(); // fixed");
  const verify = (runner: TestRunner, ignoredFlaky?: () => readonly string[], fullSuiteRuns = 3) =>
    new Verifier({ runner, cwd: "/x", isolatedRuns: 1, fullSuiteRuns, ...(ignoredFlaky ? { ignoredFlaky } : {}) }).verify(TARGET, before, after);

  it("an unrelated flaky failure is ignored: every run counts as a pass, targetPassed=3/3", async () => {
    const runner = new ScriptedRunner([["Other::fine"], [], ["Other::fine"]]);
    const verdict = await verify(runner, () => ["Other::fine"]);
    expect(verdict).toMatchObject({ ok: true, fullSuitePasses: 3, targetPasses: 3, targetResults: ["passed", "passed", "passed"], ignoredFlaky: ["Other::fine"] });
  });

  it("the target failing in any run rejects the fix, even when it is in the ignore set", async () => {
    const runner = new ScriptedRunner([["Other::fine"], [TARGET, "Other::fine"]]);
    const verdict = await verify(runner, () => [TARGET, "Other::fine"]);
    expect(verdict).toMatchObject({ ok: false, reason: "full_suite_run_failed", fullSuiteRuns: 2, fullSuitePasses: 1, targetPasses: 1, targetResults: ["passed", "failed"] });
    expect(verdict.detail).toMatch(/^full-suite random-order run 2\/3 seed=\d+: the target failed/);
  });

  it("a full-suite run that does not run the target rejects the fix", async () => {
    const runner = new ScriptedRunner([[]], ["Other::fine"]);
    const verdict = await verify(runner);
    // retried once on the same seed, then reported as never having executed
    expect(verdict).toMatchObject({ ok: false, reason: "target_errored", targetResults: ["missing>missing"], targetRetries: 1 });
    expect(verdict.detail).toContain("the target did not run, again on its retry");
  });

  it("a test with no failure history failing is a regression, listing every name (10 at most)", async () => {
    const many = Array.from({ length: 12 }, (_, i) => `New::t${String(i).padStart(2, "0")}`);
    const runner = new ScriptedRunner([["Other::fine", ...many]], [TARGET, "Other::fine", ...many]);
    const verdict = await verify(runner, () => ["Other::fine"]);
    expect(verdict).toMatchObject({ ok: false, reason: "new_failure_outside_history", targetResults: ["passed"], ignoredFlaky: ["Other::fine"] });
    expect(verdict.detail).toContain(`12 test(s) with no failure history in this run failed: ${many.slice(0, 10).join(", ")} (+2 more)`);
  });

  it("a test the Hunter finds during verification is ignored from that run on; the set is asked again at every failing run", async () => {
    const runner = new ScriptedRunner([[], ["Other::fine"], ["Other::fine"]]);
    let asked = 0;
    const verdict = await verify(runner, () => {
      asked += 1;
      return runner.calls.length >= 3 ? ["Other::fine"] : []; // found by the Hunter after the first full-suite run
    });
    expect(verdict).toMatchObject({ ok: true, targetPasses: 3, ignoredFlaky: ["Other::fine"] });
    expect(asked).toBe(2);
  });
});
