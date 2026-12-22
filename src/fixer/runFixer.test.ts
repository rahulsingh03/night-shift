import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../events/EventLog.js";
import { ORDER_CHECK_SEEDS } from "../hunter/classify.js";
import { QueueStore } from "../queue/QueueStore.js";
import { PestRunner } from "../testrunner/PestRunner.js";
import { resolvePinnedCommit } from "../workspace/isolation.js";
import type { TestRunResult } from "../testrunner/types.js";
import { OmegaFinalResponseRequiredError } from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { FakeFixerAgent, RealFixerAgent, type FixerAgent, type FixInput } from "./FixerAgent.js";
import { ModelKeyRejectedError } from "../supervisor/workerHalt.js";
import { InfrastructureGate } from "./infrastructureGate.js";
import { attemptOneFix, MAX_FIX_ATTEMPTS, type FixerContext } from "./runFixer.js";

// Test-only helper for a fixture repo; same PATH-by-design reasoning as other gitOps-adjacent tests.
function git(args: readonly string[], cwd: string): string {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const TEST_SOURCE_BEFORE = `<?php
it('it is flaky', function () {
    expect(true)->toBeTrue();
});
`;

/**
 * An agent stand-in that edits the test file exactly as instructed, so a test can drive the
 * orchestrator through a real file edit and a real git commit without a model.
 */
class ScriptedEditAgent implements FixerAgent {
  constructor(private readonly newContent: string | null) {}
  async attemptFix(): Promise<void> {
    if (this.newContent !== null) writeFileSync(this.filePath!, this.newContent, "utf8");
    return Promise.resolve();
  }
  filePath: string | null = null;
}

function createFixtureRepo(root: string): string {
  const repoPath = join(root, "fixture-drop");
  git(["init", "-q", repoPath], root);
  const testsDir = join(repoPath, "tests");
  writeFileSync(join(repoPath, "README.md"), "fixture\n", "utf8");
  mkdirSync(testsDir, { recursive: true });
  writeFileSync(join(testsDir, "FooTest.php"), TEST_SOURCE_BEFORE, "utf8");
  git(["add", "."], repoPath);
  git(["-c", "user.email=t@t.local", "-c", "user.name=T", "commit", "-q", "-m", "initial"], repoPath);
  return repoPath;
}

function writeFakePestBinary(dir: string, exitCode: number): string {
  const path = join(dir, "fake-pest.mjs");
  writeFileSync(
    path,
    [
      "#!/usr/bin/env node",
      'import { writeFileSync } from "node:fs";',
      "const args = process.argv.slice(2);",
      'const junitIdx = args.indexOf("--log-junit");',
      `const exitCode = ${exitCode};`,
      "const caseXml = exitCode === 0",
      '  ? \'<testcase name="it is flaky" class="FooTest"/>\'',
      '  : \'<testcase name="it is flaky" class="FooTest"><failure>still flaky</failure></testcase>\';',
      'writeFileSync(args[junitIdx + 1], `<testsuite>${caseXml}</testsuite>`, "utf8");',
      "process.exit(exitCode);",
      "",
    ].join("\n"),
    "utf8"
  );
  chmodSync(path, 0o755);
  return path;
}

/**
 * Behaves like real PHPUnit/Pest about its config: if the --configuration file is missing it prints
 * the error to stdout (echoing DB_PASSWORD, to prove redaction) and exits 2 without writing junit.
 */
function writeConfigAwarePestBinary(dir: string): string {
  const path = join(dir, "config-aware-pest.mjs");
  writeFileSync(
    path,
    [
      "#!/usr/bin/env node",
      'import { existsSync, writeFileSync } from "node:fs";',
      "const args = process.argv.slice(2);",
      'const config = (args.find((a) => a.startsWith("--configuration=")) ?? "").slice("--configuration=".length);',
      "if (!config || !existsSync(config)) {",
      '  console.log(`Could not read XML from file "${config}" (password ${process.env.DB_PASSWORD ?? ""})`);',
      "  process.exit(2);",
      "}",
      'const junitIdx = args.indexOf("--log-junit");',
      'writeFileSync(args[junitIdx + 1], \'<testsuite><testcase name="it is flaky" class="FooTest"><failure>still flaky</failure></testcase></testsuite>\', "utf8");',
      "process.exit(1);",
      "",
    ].join("\n"),
    "utf8"
  );
  chmodSync(path, 0o755);
  return path;
}

const GENERATED_FILES = ["phpunit.nightshift.xml", ".env.testing", join("vendor", "autoload.php")];

describe("attemptOneFix", () => {
  let root: string;
  let worktreePath: string;
  let queue: QueueStore;
  let events: EventLog;
  let baseCommit: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-runfixer-"));
    worktreePath = createFixtureRepo(root);
    baseCommit = resolvePinnedCommit(worktreePath);
    queue = new QueueStore(join(root, "queue.sqlite"));
    events = new EventLog(join(root, "runs", "r1", "events.jsonl"), "fixer");
    queue.registerCandidate("FooTest::it is flaky");
    queue.confirmFlaky("FooTest::it is flaky", { flakeRate: 0.3, category: "race", notes: "two writers race" });
  });

  afterEach(() => {
    queue.close();
    rmSync(root, { recursive: true, force: true });
  });

  function baseContext(agent: FixerAgent, pestExitCode: number, overrides: Partial<FixerContext> = {}): FixerContext {
    return {
      worktreePath,
      appPath: worktreePath,
      appSubdir: "",
      baseCommit,
      queue,
      runner: new PestRunner({ pestBinary: writeFakePestBinary(root, pestExitCode) }),
      agent,
      events,
      workerId: "fixer-1",
      leaseMs: 60_000,
      timeoutMs: 5_000,
      psr4Mappings: [{ prefix: "", path: "tests/" }], // the fixture's class "FooTest" has no namespace prefix
      verifierOptions: { isolatedRuns: 2, fullSuiteRuns: 1 },
      ...overrides,
    };
  }

  it("returns no_task when nothing is confirmed_flaky", async () => {
    const other = new QueueStore(join(root, "empty-queue.sqlite"));
    try {
      const ctx = baseContext(new FakeFixerAgent(), 0, { queue: other });
      const result = await attemptOneFix(ctx);
      expect(result).toEqual({ outcome: "no_task" });
    } finally {
      other.close();
    }
  });

  it("claims, creates a branch, commits, and marks fixed when the Verifier passes", async () => {
    const agent = new ScriptedEditAgent(
      TEST_SOURCE_BEFORE.replace("expect(true)->toBeTrue();", "expect(true)->toBeTrue(); // fixed")
    );
    agent.filePath = join(worktreePath, "tests", "FooTest.php");
    const ctx = baseContext(agent, 0);

    const result = await attemptOneFix(ctx);

    expect(result.outcome).toBe("fixed");
    expect(queue.getByTestId("FooTest::it is flaky")?.state).toBe("fixed");
    expect(git(["branch", "--show-current"], worktreePath)).toBe("nightshift/fix-footest-it-is-flaky");
    expect(git(["log", "-1", "--format=%s"], worktreePath)).toContain("fix flaky test");
    expect(git(["status", "--porcelain"], worktreePath)).toBe(""); // committed, nothing left uncommitted
  });

  it("returns an unchanged (still-flaky) fix to confirmed_flaky when attempts remain", async () => {
    const ctx = baseContext(new FakeFixerAgent(), 1); // FakeFixerAgent never edits anything; pest reports still-failing

    const result = await attemptOneFix(ctx);

    expect(result.outcome).toBe("retrying");
    const task = queue.getByTestId("FooTest::it is flaky")!;
    expect(task.state).toBe("confirmed_flaky");
    expect(task.attempts).toBe(1);
    // the attempt's branch and any edits were cleaned up; back at the base commit, no stray branch
    expect(git(["branch", "--list", "nightshift/fix-footest-it-is-flaky"], worktreePath)).toBe("");
    expect(git(["rev-parse", "HEAD"], worktreePath)).toBe(baseCommit);
  });

  it("moves to needs_human once MAX_FIX_ATTEMPTS is reached, never oversells the retry budget", async () => {
    for (let i = 0; i < MAX_FIX_ATTEMPTS; i += 1) {
      const ctx = baseContext(new FakeFixerAgent(), 1);
      const result = await attemptOneFix(ctx);
      if (i < MAX_FIX_ATTEMPTS - 1) {
        expect(result.outcome).toBe("retrying");
      } else {
        expect(result.outcome).toBe("needs_human");
      }
    }
    const task = queue.getByTestId("FooTest::it is flaky")!;
    expect(task.state).toBe("needs_human");
    expect(task.attempts).toBe(MAX_FIX_ATTEMPTS);
  });

  it("starts every attempt at the pinned commit with a rebuilt config, wherever the worktree was left", async () => {
    writeFileSync(join(worktreePath, "tests", "FooTest.php"), "<?php // an earlier run's commit\n", "utf8");
    git(["-c", "user.email=t@t.local", "-c", "user.name=T", "commit", "-qam", "elsewhere"], worktreePath);
    const elsewhere = git(["rev-parse", "HEAD"], worktreePath);
    git(["checkout", "-q", "--detach"], worktreePath);
    const checks: { refreshConfig: boolean | undefined; head: string }[] = [];
    let headDuringFix = "";
    const agent: FixerAgent = {
      attemptFix: async () => {
        headDuringFix = git(["rev-parse", "HEAD"], worktreePath);
      },
    };

    await attemptOneFix(
      baseContext(agent, 1, {
        ensureWorkspaceIntegrity: (options) => {
          checks.push({ refreshConfig: options?.refreshConfig, head: git(["rev-parse", "HEAD"], worktreePath) });
          return [];
        },
      })
    );

    expect(elsewhere).not.toBe(baseCommit);
    expect(headDuringFix).toBe(baseCommit);
    expect(checks[0]).toEqual({ refreshConfig: true, head: baseCommit });
    expect(checks.slice(1).every((check) => check.refreshConfig === false)).toBe(true); // never after the agent's edits
  });

  it("\"No tests found\" sends the task straight to needs_human (test_not_found) and releases it; the next task goes on", async () => {
    const noTests: FixerContext["runner"] = {
      run: () =>
        Promise.resolve({ exitCode: 1, timedOut: false, cases: [], output: "\n   INFO  No tests found.\n\n", stderr: "", durationMs: 1, command: "fake" }),
    };
    queue.registerCandidate("FooTest::second");
    queue.confirmFlaky("FooTest::second", { flakeRate: 0.1, category: "race", notes: "n" });

    const result = await attemptOneFix(baseContext(new FakeFixerAgent(), 1, { runner: noTests }));

    expect(result.outcome).toBe("needs_human");
    expect(result.infrastructureKind).toBeUndefined();
    const task = queue.getByTestId(result.testId!)!;
    expect(task).toMatchObject({ state: "needs_human", claimedBy: null, leaseExpiresAt: null });
    expect(task.notes).toMatch(/^test_not_found: /);
    const next = await attemptOneFix(baseContext(new FakeFixerAgent(), 1));
    expect(new Set([result.testId, next.testId])).toEqual(new Set(["FooTest::it is flaky", "FooTest::second"]));
  });

  it("a rejected model key gives the task back with its attempt and a clean worktree, and is rethrown", async () => {
    const rejected = new ModelKeyRejectedError("check OPENAI_API_KEY", "401");
    const agent: FixerAgent = {
      attemptFix: () => {
        writeFileSync(join(worktreePath, "tests", "FooTest.php"), "<?php // half an edit\n", "utf8");
        return Promise.reject(rejected);
      },
    };
    await expect(attemptOneFix(baseContext(agent, 0))).rejects.toBe(rejected);
    expect(queue.getByTestId("FooTest::it is flaky")).toMatchObject({ state: "confirmed_flaky", attempts: 0, claimedBy: null });
    expect(git(["rev-parse", "HEAD"], worktreePath)).toBe(baseCommit);
    expect(git(["status", "--short", "--untracked-files=no"], worktreePath)).toBe("");
  });

  describe("the model ends without a final response", () => {
    /** Throws `error` on its first call (after writing `edit` to the test file, if given), then does nothing. */
    class FailingOnceAgent implements FixerAgent {
      readonly inputs: FixInput[] = [];
      constructor(
        private readonly error: Error,
        private readonly edit?: string
      ) {}
      attemptFix(input: FixInput): Promise<void> {
        this.inputs.push(input);
        if (this.inputs.length > 1) return Promise.resolve();
        if (this.edit !== undefined) writeFileSync(join(worktreePath, "tests", "FooTest.php"), this.edit, "utf8");
        return Promise.reject(this.error);
      }
    }
    const attemptsDir = (): string => join(root, "runs", "r1", "attempts");
    const loggedTypes = (): string[] =>
      readFileSync(join(root, "runs", "r1", "events.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { type: string }).type);

    it("with edits in the worktree, the edits are verified: a passing fix is committed as fixed, and its diff saved", async () => {
      const fix = TEST_SOURCE_BEFORE.replace("expect(true)->toBeTrue();", "expect(true)->toBeTrue(); // fixed");
      const agent = new FailingOnceAgent(new OmegaFinalResponseRequiredError("empty_response", 8, "stop"), fix);

      const result = await attemptOneFix(baseContext(agent, 0, { attemptsDir: attemptsDir() }));

      expect(result).toMatchObject({ outcome: "fixed", testId: "FooTest::it is flaky" });
      expect(loggedTypes()).toEqual(expect.arrayContaining(["attempt_diff_saved", "empty_final_response", "verified", "fixed"]));
      expect(loggedTypes()).not.toContain("model_no_final_response");
      const [saved] = readdirSync(attemptsDir());
      expect(saved).toMatch(/^\d{8}T\d{6}Z-footest-it-is-flaky-attempt1\.diff$/);
      expect(readFileSync(join(attemptsDir(), saved!), "utf8")).toContain("+    expect(true)->toBeTrue(); // fixed");
    });

    it("with edits that fail verification after a 'length' ending: an ordinary failed attempt, and the retry is still told to be concise", async () => {
      const agent = new FailingOnceAgent(new OmegaFinalResponseRequiredError("empty_response", 8, "length"), "<?php // half an edit\n");
      const result = await attemptOneFix(baseContext(agent, 1));
      expect(result).toMatchObject({ outcome: "retrying" });
      expect(loggedTypes()).toContain("verified");
      expect(queue.getByTestId("FooTest::it is flaky")!.notes).toMatch(/^test_removed: [\s\S]*\nmodel_no_final_response: truncated=true .*\(its edits were verified\)$/);
      await attemptOneFix(baseContext(agent, 1));
      expect(agent.inputs[1]!.concise).toBe(true);
    });

    it("the saved diff has new files and leaves out the files Night Shift generates", async () => {
      const agent: FixerAgent = {
        attemptFix: () => {
          writeFileSync(join(worktreePath, "Helper.php"), "<?php\nfunction helper() {}\n", "utf8");
          writeFileSync(join(worktreePath, ".env.testing"), "APP_ENV=testing\n", "utf8");
          return Promise.resolve();
        },
      };
      await attemptOneFix(baseContext(agent, 1, { attemptsDir: attemptsDir() }));
      const diff = readFileSync(join(attemptsDir(), readdirSync(attemptsDir())[0]!), "utf8");
      expect(diff).toContain("diff --git a/Helper.php b/Helper.php\nnew file mode 100644");
      expect(diff).toContain("+function helper() {}");
      expect(diff).not.toContain(".env.testing");
    });

    it("an attempt with no edits saves no diff", async () => {
      await attemptOneFix(baseContext(new FailingOnceAgent(new OmegaFinalResponseRequiredError("empty_response", 8, "stop")), 1, { attemptsDir: attemptsDir() }));
      expect(existsSync(attemptsDir())).toBe(false);
    });

    const modelEvents = (): string[] =>
      readFileSync(join(root, "runs", "r1", "events.jsonl"), "utf8").split("\n").filter((line) => line.includes('"model_no_final_response"'));

    it("with no edits it is model_no_final_response: it uses the attempt, releases the lease, keeps the hypothesis, and the next attempt is told to be concise", async () => {
      const agent = new FailingOnceAgent(new OmegaFinalResponseRequiredError("empty_response", 8, "length"));

      const result = await attemptOneFix(baseContext(agent, 1));

      expect(result).toMatchObject({ outcome: "retrying", testId: "FooTest::it is flaky" });
      const task = queue.getByTestId("FooTest::it is flaky")!;
      expect(task).toMatchObject({ state: "confirmed_flaky", attempts: 1, claimedBy: null, leaseExpiresAt: null });
      expect(task.notes).toBe("two writers race\nmodel_no_final_response: truncated=true reason=empty_response finish=length turn=8");
      expect(git(["rev-parse", "HEAD"], worktreePath)).toBe(baseCommit);
      expect(git(["status", "--short", "--untracked-files=no"], worktreePath)).toBe("");
      expect(modelEvents()).toHaveLength(1);
      expect(modelEvents()[0]).toContain("attempt=1/3 edits=0 truncated=true");
      expect(agent.inputs[0]!.concise).toBeUndefined();

      await attemptOneFix(baseContext(agent, 1));
      expect(agent.inputs[1]).toMatchObject({ concise: true, notes: task.notes });
    });

    it("an empty answer that did not hit the output limit gets no concise note; a later failure of another kind drops the marker", async () => {
      const agent = new FailingOnceAgent(new OmegaFinalResponseRequiredError("empty_response", 2, "stop"));
      await attemptOneFix(baseContext(agent, 1));
      await attemptOneFix(baseContext(agent, 1)); // verification fails: notes are replaced by its reason
      expect(agent.inputs[1]!.concise).toBeUndefined();
      expect(queue.getByTestId("FooTest::it is flaky")!.notes).not.toContain("model_no_final_response");
    });

    it("on the last attempt the task goes to needs_human, like any other failed attempt", async () => {
      for (let i = 1; i < MAX_FIX_ATTEMPTS; i += 1) await attemptOneFix(baseContext(new FakeFixerAgent(), 1));
      const result = await attemptOneFix(baseContext(new FailingOnceAgent(new OmegaFinalResponseRequiredError("output_truncated", 4)), 1));
      expect(result.outcome).toBe("needs_human");
      expect(queue.getByTestId("FooTest::it is flaky")).toMatchObject({ state: "needs_human", attempts: MAX_FIX_ATTEMPTS, claimedBy: null });
    });

    it("any other agent error still propagates", async () => {
      const other = new Error("provider exploded");
      await expect(attemptOneFix(baseContext(new FailingOnceAgent(other), 1))).rejects.toBe(other);
    });
  });

  it("checks an order-dependent test's fix on the seeds that exposed it", async () => {
    queue.registerCandidate("FooTest::ordered");
    queue.confirmFlaky("FooTest::ordered", { flakeRate: 0.4, category: "order_dependent", notes: "n" });
    const first = queue.claimForFixing("other", 60_000)!; // leaves only the order-dependent one
    expect(first.testId).toBe("FooTest::it is flaky");
    const seeds: number[] = [];
    const runner: FixerContext["runner"] = {
      run: (options) => {
        if (options.randomOrderSeed !== undefined) seeds.push(options.randomOrderSeed);
        const cases = [{ classname: "FooTest", name: "ordered", status: "passed" as const }];
        return Promise.resolve({ exitCode: 0, timedOut: false, cases, output: "", stderr: "", durationMs: 1, command: "fake" });
      },
    };
    writeFileSync(join(worktreePath, "tests", "FooTest.php"), TEST_SOURCE_BEFORE.replace("it is flaky", "ordered"), "utf8");
    git(["-c", "user.email=t@t.local", "-c", "user.name=T", "commit", "-qam", "ordered"], worktreePath);
    const pinned = git(["rev-parse", "HEAD"], worktreePath);
    await attemptOneFix(baseContext(new FakeFixerAgent(), 0, { runner, baseCommit: pinned, verifierOptions: { isolatedRuns: 1, fullSuiteRuns: 5 } }));
    expect(seeds).toEqual([...ORDER_CHECK_SEEDS]);
  });

  describe("other known-flaky tests and outages", () => {
    const TARGET = "FooTest::it is flaky";
    const result = (failing: readonly string[], output = ""): TestRunResult => ({
      exitCode: failing.length > 0 || output !== "" ? 1 : 0,
      timedOut: false,
      cases: ["it is flaky", "queued", "ordered", "human", "new"].map((name) => ({
        classname: "FooTest",
        name,
        status: failing.includes(name) ? ("failed" as const) : ("passed" as const),
      })),
      output,
      stderr: "",
      durationMs: 1,
      command: "fake",
    });
    const runnerOf = (respond: (fullSuite: boolean) => TestRunResult): FixerContext["runner"] => ({
      run: (options) => Promise.resolve(respond(options.filter === undefined)),
    });
    const logged = (type: string): { task: string; detail: string }[] =>
      readFileSync(join(root, "runs", "r1", "events.jsonl"), "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { type: string; task: string; detail: string })
        .filter((e) => e.type === type);
    const connectionRefused = runnerOf(() => result(["it is flaky"], "SQLSTATE[HY000] [2002] Connection refused"));

    function fillQueue(): void {
      const confirm = (store: QueueStore, name: string, category: "race" | "order_dependent"): void => {
        store.registerCandidate(`FooTest::${name}`);
        store.confirmFlaky(`FooTest::${name}`, { flakeRate: 0.1, category, notes: "n" });
      };
      const target = queue.claimForFixing("setup", 60_000)!; // the only claimable task so far
      confirm(queue, "human", "race");
      queue.markNeedsHuman(queue.claimForFixing("setup", 60_000)!.id, "setup", "n");
      queue.returnToQueueKeepingAttempt(target.id, "setup");
      // Confirmed an hour later, so the target is always claimed first.
      const later = new QueueStore(join(root, "queue.sqlite"), { clock: () => new Date(Date.now() + 3_600_000) });
      confirm(later, "ordered", "order_dependent");
      confirm(later, "queued", "race");
      later.close();
    }

    it("accepts a fix when only queued, order-dependent or needs_human tests fail in the full suite, and logs them", async () => {
      fillQueue();
      const runner = runnerOf((fullSuite) => result(fullSuite ? ["queued", "ordered", "human"] : []));
      expect(await attemptOneFix(baseContext(new FakeFixerAgent(), 0, { runner }))).toMatchObject({ outcome: "fixed", testId: TARGET });
      expect(logged("verified")[0]!.detail).toContain('targetPassed=1/1 targetRuns=[passed] ignoredFlaky=3 ["FooTest::human","FooTest::ordered","FooTest::queued"]');
    });

    it.each([
      ["it is flaky", "full_suite_run_failed"],
      ["new", "new_failure_outside_history"],
    ])("still rejects the fix when %j fails in the full suite (%s)", async (name, reason) => {
      fillQueue();
      const runner = runnerOf((fullSuite) => result(fullSuite ? ["queued", name] : []));
      const attempt = await attemptOneFix(baseContext(new FakeFixerAgent(), 0, { runner }));
      expect(attempt).toMatchObject({ outcome: "retrying", testId: TARGET });
      expect(attempt.detail).toContain(reason);
      if (name === "new") expect(attempt.detail).toContain("FooTest::new");
    });

    describe("the ignore set: Hunter failure history plus the queue in any state past candidate", () => {
      const OTHERS = ["a", "b", "c", "d", "e", "f", "g"];
      /** A full suite with the target and OTHERS; `failing` fail, everything else passes. */
      const suite = (failing: readonly string[]): TestRunResult => ({
        exitCode: failing.length > 0 ? 1 : 0,
        timedOut: false,
        cases: ["it is flaky", ...OTHERS].map((name) => ({ classname: "FooTest", name, status: failing.includes(name) ? ("failed" as const) : ("passed" as const) })),
        output: "",
        stderr: "",
        durationMs: 1,
        command: "fake",
      });
      const ids = (names: readonly string[]): string[] => names.map((name) => `FooTest::${name}`);
      /** The real Fixer agent, driven by a scripted model that only reads the test and says it is done. */
      const scriptedFixer = (): RealFixerAgent => {
        const model = scriptedModel({
          turns: [{ content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "tests/FooTest.php" } }] }, "Done."],
        });
        return new RealFixerAgent({ model: model.id, providers: [model], appPath: worktreePath, store: queue });
      };

      it("unrelated flaky failures never fail the attempt: history, fixing, fixed and broken tests are ignored; the log lists a count and 5 names", async () => {
        for (const name of ["e", "f", "g"]) queue.registerCandidate(`FooTest::${name}`);
        queue.markBroken("FooTest::g", "always failed");
        // e: being fixed by another Fixer; f: already fixed
        for (const name of ["e", "f"]) queue.confirmFlaky(`FooTest::${name}`, { flakeRate: 0.1, category: "race", notes: "n" });
        const target = queue.claimForFixing("setup", 60_000)!;
        queue.markFixed(queue.claimForFixing("setup", 60_000)!.id, "setup");
        queue.claimForFixing("other-fixer", 600_000);
        queue.returnToQueueKeepingAttempt(target.id, "setup");
        const runner = runnerOf((fullSuite) => suite(fullSuite ? OTHERS : []));

        const attempt = await attemptOneFix(baseContext(scriptedFixer(), 0, { runner, failureHistory: () => ids(["a", "b", "c", "d"]), verifierOptions: { isolatedRuns: 1, fullSuiteRuns: 2 } }));

        expect(attempt).toMatchObject({ outcome: "fixed", testId: TARGET });
        const detail = logged("verified")[0]!.detail;
        expect(detail).toContain(`targetPassed=2/2 targetRuns=[passed,passed] ignoredFlaky=7 ${JSON.stringify(ids(["a", "b", "c", "d", "e"]))}`);
        expect(detail).not.toContain("FooTest::f");
      });

      it("a candidate with no recorded failure is a regression, named in the reason", async () => {
        queue.registerCandidate("FooTest::b"); // seen by the Hunter, never failed
        const runner = runnerOf((fullSuite) => suite(fullSuite ? ["a", "b"] : []));
        const attempt = await attemptOneFix(baseContext(scriptedFixer(), 0, { runner, failureHistory: () => ids(["a"]) }));
        expect(attempt).toMatchObject({ outcome: "retrying", testId: TARGET });
        expect(attempt.detail).toContain("new_failure_outside_history");
        expect(attempt.detail).toContain("failed: FooTest::b.");
      });

      it("a test the Hunter records a failure for during verification is ignored from then on", async () => {
        let fullRuns = 0;
        const runner = runnerOf((fullSuite) => {
          if (!fullSuite) return suite([]);
          fullRuns += 1;
          return suite(fullRuns >= 2 ? ["c"] : []);
        });
        const history = (): string[] => (fullRuns >= 2 ? ids(["c"]) : []);
        const attempt = await attemptOneFix(baseContext(scriptedFixer(), 0, { runner, failureHistory: history, verifierOptions: { isolatedRuns: 1, fullSuiteRuns: 3 } }));
        expect(attempt).toMatchObject({ outcome: "fixed" });
        expect(logged("verified")[0]!.detail).toContain('targetPassed=3/3 targetRuns=[passed,passed,passed] ignoredFlaky=1 ["FooTest::c"]');
      });

      it("the target failing is rejected however many other tests are ignored", async () => {
        let fullRuns = 0;
        const runner = runnerOf((fullSuite) => {
          if (!fullSuite) return suite([]);
          fullRuns += 1;
          return suite(fullRuns === 2 ? ["it is flaky", "a"] : ["a"]);
        });
        const attempt = await attemptOneFix(baseContext(scriptedFixer(), 0, { runner, failureHistory: () => ids(["a", "it is flaky"]), verifierOptions: { isolatedRuns: 1, fullSuiteRuns: 3 } }));
        expect(attempt).toMatchObject({ outcome: "retrying" });
        expect(attempt.detail).toContain("full_suite_run_failed");
        expect(logged("verified")[0]!.detail).toContain("targetPassed=1/2 targetRuns=[passed,failed]");
      });
    });

    it("a database outage never uses an attempt: the task is released with its notes, however often it happens", async () => {
      const infrastructure = new InfrastructureGate(() => Promise.resolve({ ok: false, detail: "database: Connection refused" }));
      for (let i = 0; i < MAX_FIX_ATTEMPTS + 2; i += 1) {
        const attempt = await attemptOneFix(baseContext(new FakeFixerAgent(), 0, { runner: connectionRefused, infrastructure }));
        expect(attempt).toMatchObject({ outcome: "waiting_for_infrastructure", detail: "connectivity: database: Connection refused" });
        expect(queue.getByTestId(TARGET)).toMatchObject({ state: "confirmed_flaky", attempts: 0, claimedBy: null, leaseExpiresAt: null, notes: "two writers race" });
      }
      expect(logged("infrastructure_failure")[0]!.detail).toContain("attempt not used");
      // the services are back: the first attempt is still attempt 1
      await attemptOneFix(baseContext(new FakeFixerAgent(), 0));
      expect(logged("claimed").at(-1)!.detail).toBe("attempt 1/3");
    });

    it("connection errors in one test's output while the services are up do use attempts, so it cannot loop forever", async () => {
      const infrastructure = new InfrastructureGate(() => Promise.resolve({ ok: true, detail: "all answer" }));
      const outcomes: string[] = [];
      for (let i = 0; i < MAX_FIX_ATTEMPTS + 1; i += 1) {
        outcomes.push((await attemptOneFix(baseContext(new FakeFixerAgent(), 0, { runner: connectionRefused, infrastructure }))).outcome);
      }
      expect(outcomes).toEqual(["waiting_for_infrastructure", "infrastructure_failure", "infrastructure_failure", "needs_human"]);
      expect(queue.getByTestId(TARGET)?.notes).toMatch(/^infrastructure_failure: /);
    });
  });

  it("logs a failure's error text once, cut to 5 lines; retrying and needs_human point to that event", async () => {
    const trace = Array.from({ length: 9 }, (_, i) => `trace line ${i + 1}`).join("\n");
    const runner: FixerContext["runner"] = {
      run: () =>
        Promise.resolve({
          exitCode: 1,
          timedOut: false,
          cases: [{ classname: "FooTest", name: "it is flaky", status: "failed", message: trace }],
          output: "",
          stderr: "",
          durationMs: 1,
          command: "fake",
        }),
    };
    for (let i = 0; i < MAX_FIX_ATTEMPTS; i += 1) await attemptOneFix(baseContext(new FakeFixerAgent(), 1, { runner }));

    const logged = readFileSync(join(root, "runs", "r1", "events.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { timestamp: string; type: string; detail: string });
    const verified = logged.filter((e) => e.type === "verified");
    const followUps = logged.filter((e) => e.type === "retrying" || e.type === "needs_human");
    expect(verified).toHaveLength(3);
    expect(followUps.map((e) => e.type)).toEqual(["retrying", "retrying", "needs_human"]);
    for (const [i, event] of verified.entries()) {
      expect(event.detail).toContain("trace line 5\n… [4 more lines]");
      expect(event.detail).not.toContain("trace line 6");
      expect(followUps[i]!.detail).toBe(
        `attempt=${i + 1}/3 reason=isolated_run_failed isolated=0/1 fullSuite=0/0 targetPassed=0/0 targetRuns=[]; error text in the verified event at ${event.timestamp}`
      );
    }
    expect(queue.getByTestId("FooTest::it is flaky")?.notes).toContain("trace line 9"); // the task keeps the full text
  });

  describe("reset-then-run (regression: run-20261222-075613)", () => {
    const fakeCredential = ["not", "a", "real", "value"].join("-");

    function writeGeneratedFiles(): void {
      // untracked and NOT gitignored, exactly like in drop2's worktrees
      writeFileSync(join(worktreePath, "phpunit.nightshift.xml"), "<phpunit/>\n", "utf8");
      writeFileSync(join(worktreePath, ".env.testing"), "APP_ENV=testing\n", "utf8");
      mkdirSync(join(worktreePath, "vendor"), { recursive: true });
      writeFileSync(join(worktreePath, "vendor", "autoload.php"), "<?php\n", "utf8");
    }

    function configAwareContext(overrides: Partial<FixerContext> = {}): FixerContext {
      return baseContext(new FakeFixerAgent(), 1, {
        runner: new PestRunner({ pestBinary: writeConfigAwarePestBinary(root) }),
        childEnv: { PATH: process.env.PATH ?? "", DB_PASSWORD: fakeCredential },
        ...overrides,
      });
    }

    it("two consecutive attempts both really run: the reset keeps phpunit.nightshift.xml, .env.testing and vendor/", async () => {
      writeGeneratedFiles();

      const first = await attemptOneFix(configAwareContext());
      const second = await attemptOneFix(configAwareContext());

      expect(first.outcome).toBe("retrying");
      expect(second.outcome).toBe("retrying"); // before the fix: infrastructure_failure, exit=2
      for (const file of GENERATED_FILES) expect(existsSync(join(worktreePath, file))).toBe(true);
      expect(queue.getByTestId("FooTest::it is flaky")!.attempts).toBe(2);
    });

    it("regenerates a missing generated file after the reset, via the integrity hook", async () => {
      writeGeneratedFiles();
      const repairs: string[] = [];
      const ensureWorkspaceIntegrity = (): string[] => {
        const missing = GENERATED_FILES.filter((file) => !existsSync(join(worktreePath, file)));
        if (missing.includes("phpunit.nightshift.xml")) {
          writeFileSync(join(worktreePath, "phpunit.nightshift.xml"), "<phpunit/>\n", "utf8");
        }
        repairs.push(...missing);
        return missing;
      };
      await attemptOneFix(configAwareContext({ ensureWorkspaceIntegrity }));
      rmSync(join(worktreePath, "phpunit.nightshift.xml")); // lost some other way

      const second = await attemptOneFix(configAwareContext({ ensureWorkspaceIntegrity }));

      expect(second.outcome).toBe("retrying");
      expect(repairs).toContain("phpunit.nightshift.xml");
    });

    it("infrastructure failures use up the task's attempts: needs_human after 3, and the next task goes on", async () => {
      queue.registerCandidate("FooTest::second");
      for (let i = 1; i <= MAX_FIX_ATTEMPTS; i += 1) {
        const result = await attemptOneFix(configAwareContext());
        expect(result).toMatchObject({ testId: "FooTest::it is flaky", infrastructureKind: "runner" });
        expect(result.outcome).toBe(i < MAX_FIX_ATTEMPTS ? "infrastructure_failure" : "needs_human");
      }
      const task = queue.getByTestId("FooTest::it is flaky")!;
      expect(task).toMatchObject({ state: "needs_human", claimedBy: null, attempts: MAX_FIX_ATTEMPTS });
      expect(task.notes).toMatch(/^infrastructure_failure: /);
      const logged = readFileSync(join(root, "runs", "r1", "events.jsonl"), "utf8");
      expect(logged).toMatch(/"type":"needs_human","detail":"attempt=3\/3 reason=infrastructure_failure /);

      queue.confirmFlaky("FooTest::second", { flakeRate: 0.1, category: "race", notes: "n" });
      expect((await attemptOneFix(configAwareContext())).testId).toBe("FooTest::second");
      expect(queue.getByTestId("FooTest::second")?.attempts).toBe(1); // counted per task
    });

    it("an infrastructure failure counts as an attempt and logs the redacted stdout tail", async () => {
      // no generated files at all: pest exits 2 with its config error on stdout
      const result = await attemptOneFix(configAwareContext());

      expect(result.outcome).toBe("infrastructure_failure");
      const task = queue.getByTestId("FooTest::it is flaky")!;
      expect(task.state).toBe("confirmed_flaky");
      expect(task.attempts).toBe(1);
      expect(result.detail).toContain("stdoutTail=");
      expect(result.detail).toContain("Could not read XML");
      expect(result.detail).not.toContain(fakeCredential);
      expect(result.detail).toContain("[redacted]");
    });
  });

  describe("baseline-aware full-suite verification (regression: run-20261222-083029)", () => {
    /** --filter runs: the target passes. Full-suite runs: the target passes, Env::needs kafka always fails. */
    function writeEnvBrokenPestBinary(): string {
      const path = join(root, "env-broken-pest.mjs");
      writeFileSync(
        path,
        [
          "#!/usr/bin/env node",
          'import { writeFileSync } from "node:fs";',
          "const args = process.argv.slice(2);",
          'const filtered = args.some((a) => a.startsWith("--filter"));',
          "const target = '<testcase name=\"it is flaky\" class=\"FooTest\"/>';",
          "const broken = '<testcase name=\"needs kafka\" class=\"Env\"><failure>no broker</failure></testcase>';",
          'writeFileSync(args[args.indexOf("--log-junit") + 1], `<testsuite>${target}${filtered ? "" : broken}</testsuite>`, "utf8");',
          "process.exit(filtered ? 0 : 1);",
          "",
        ].join("\n"),
        "utf8"
      );
      chmodSync(path, 0o755);
      return path;
    }

    function fixingAgent(): ScriptedEditAgent {
      const agent = new ScriptedEditAgent(TEST_SOURCE_BEFORE.replace("expect(true)->toBeTrue();", "expect(true)->toBeTrue(); // fixed"));
      agent.filePath = join(worktreePath, "tests", "FooTest.php");
      return agent;
    }

    it("computes known_broken before editing, caches it, and passes a fix whose only full-suite failures are known_broken", async () => {
      const cachePath = join(root, "runs", "r1", "fixer-baseline.json");
      const ctx = baseContext(fixingAgent(), 0, {
        runner: new PestRunner({ pestBinary: writeEnvBrokenPestBinary() }),
        baseline: { cachePath },
      });

      const result = await attemptOneFix(ctx);

      expect(result.outcome).toBe("fixed");
      expect(JSON.parse(readFileSync(cachePath, "utf8"))).toMatchObject({ baseCommit, knownBroken: ["Env::needs kafka"] });
      const events = readFileSync(join(root, "runs", "r1", "events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { type: string; detail: string });
      const computedIdx = events.findIndex((e) => e.type === "baseline_computed");
      expect(computedIdx).toBeGreaterThanOrEqual(0);
      expect(computedIdx).toBeLessThan(events.findIndex((e) => e.type === "branch_created")); // before any edit
      expect(events.find((e) => e.type === "verified")?.detail).toContain("knownBroken=1 excluded=[Env::needs kafka]");
    });

    it("without a baseline the same environment-broken suite fails the fix (the old behaviour)", async () => {
      const ctx = baseContext(fixingAgent(), 0, { runner: new PestRunner({ pestBinary: writeEnvBrokenPestBinary() }) });
      const result = await attemptOneFix(ctx);
      expect(result.outcome).toBe("retrying");
      expect(result.detail).toContain("new_failure_outside_history");
    });
  });

  it("never starts a 4th attempt: a task already past the cap goes straight to needs_human", async () => {
    for (let i = 0; i < MAX_FIX_ATTEMPTS; i += 1) {
      const claimed = queue.claimForFixing("fixer-1", 60_000)!; // what an older build left behind
      queue.returnToQueue(claimed.id, "fixer-1", "old infrastructure failure");
    }

    const result = await attemptOneFix(baseContext(new FakeFixerAgent(), 1));

    expect(result.outcome).toBe("needs_human");
    expect(queue.getByTestId("FooTest::it is flaky")!.state).toBe("needs_human");
  });

  it("rejects a fix that only deletes the test, via the diff guard, before spending any pest runs", async () => {
    const agent = new ScriptedEditAgent("<?php // the test is gone\n");
    agent.filePath = join(worktreePath, "tests", "FooTest.php");
    const ctx = baseContext(agent, 0); // pest would report success, but the diff guard runs first

    const result = await attemptOneFix(ctx);

    expect(result.outcome).toBe("retrying");
    expect(result.detail).toContain("test_removed");
  });

  it("never touches Drop's main branch or any other worktree: only this worktree's branch changes", async () => {
    const before = git(["log", "--oneline", "-1"], worktreePath);
    const agent = new FakeFixerAgent();
    const ctx = baseContext(agent, 1);
    await attemptOneFix(ctx);
    // the base commit's own history is untouched; only a now-deleted side branch existed transiently
    git(["checkout", "-q", baseCommit], worktreePath);
    expect(git(["log", "--oneline", "-1"], worktreePath)).toBe(before);
  });
});
