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
    expect(verdict.reason).toBe("full_suite_run_failed");
    expect(verdict.detail).toContain("1 failure(s) outside known_broken: Other::fine");
  });

  it("never excludes the test being fixed, even if it is listed as known_broken", async () => {
    const runner = new ScriptedRunner([[TARGET]]);
    const verdict = await new Verifier({ runner, cwd: "/x", isolatedRuns: 1, fullSuiteRuns: 1, knownBroken: [TARGET] }).verify(TARGET, before, after);

    expect(verdict.ok).toBe(false);
    expect(verdict.detail).toContain(TARGET);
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
    for (const failure of [TARGET, "Env::needs s3"]) {
      const runner = new ScriptedRunner([["Other::fine", failure]]);
      const ignoredFlaky = (): string[] => [TARGET, "Other::fine"];
      const verdict = await new Verifier({ runner, cwd: "/x", isolatedRuns: 1, fullSuiteRuns: 1, knownBroken: [], ignoredFlaky }).verify(TARGET, before, after);

      expect(verdict).toMatchObject({ ok: false, reason: "full_suite_run_failed", ignoredFlaky: ["Other::fine"] });
      expect(verdict.detail).toContain(`1 failure(s) outside known_broken: ${failure}`);
    }
  });

  it("uses the queue as it is at each run, and still reports a known_broken test as known_broken", async () => {
    const runner = new ScriptedRunner([[], ["Env::needs s3", "Other::fine"]]);
    // confirmed flaky only while the fix is being verified
    const ignoredFlaky = (): string[] => (runner.calls.length >= 3 ? ["Other::fine", "Env::needs s3"] : []);
    const verdict = await new Verifier({ runner, cwd: "/x", isolatedRuns: 1, fullSuiteRuns: 2, knownBroken, ignoredFlaky }).verify(TARGET, before, after);

    expect(verdict).toMatchObject({ ok: true, ignoredFlaky: ["Other::fine"], knownBrokenExcluded: ["Env::needs s3"] });
  });

  it("without a baseline keeps the strict rule: any non-zero full-suite exit fails", async () => {
    const runner = new ScriptedRunner([knownBroken]);
    const verdict = await new Verifier({ runner, cwd: "/x", isolatedRuns: 1, fullSuiteRuns: 1 }).verify(TARGET, before, after);

    expect(verdict.ok).toBe(false);
    expect(verdict.detail).toContain("exited 1");
  });
});
