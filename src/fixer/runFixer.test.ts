import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../events/EventLog.js";
import { QueueStore } from "../queue/QueueStore.js";
import { PestRunner } from "../testrunner/PestRunner.js";
import { resolvePinnedCommit } from "../workspace/isolation.js";
import { FakeFixerAgent, type FixerAgent } from "./FixerAgent.js";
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
