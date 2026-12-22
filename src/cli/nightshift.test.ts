import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRun } from "../supervisor/RunStore.js";
import { failureBanner, main } from "./nightshift.js";

// Test-only helper for a fixture repo; same PATH-by-design reasoning as other gitOps-adjacent tests.
function git(args: readonly string[], cwd: string): string {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/**
 * A fixture target repo standing in for Drop: a backend/ app with a .env, a phpunit.xml, one test
 * file, and a fake vendor/bin/pest that always reports one passing test. Real enough for the real
 * Hunter/Fixer worker processes to run against, with no PHP and no network involved.
 */
function createFixtureTargetRepo(root: string, subdir = "backend", repoName = "fixture-drop"): string {
  const repoPath = join(root, repoName);
  git(["init", "-q", repoPath], root);
  const backend = join(repoPath, subdir);
  mkdirSync(join(backend, "tests"), { recursive: true });
  mkdirSync(join(backend, "vendor", "bin"), { recursive: true });
  writeFileSync(join(backend, ".env"), "APP_KEY=base64:fixture\n", "utf8");
  writeFileSync(join(backend, "phpunit.xml"), "<phpunit><php></php></phpunit>\n", "utf8");
  writeFileSync(join(backend, "tests", "FooTest.php"), "<?php\nit('t', function () {\n    expect(true)->toBeTrue();\n});\n", "utf8");

  const pestPath = join(backend, "vendor", "bin", "pest");
  writeFileSync(
    pestPath,
    [
      "#!/usr/bin/env node",
      'import { writeFileSync } from "node:fs";',
      "const args = process.argv.slice(2);",
      // The startup smoke test calls "<binary> --version"; a dedicated env var lets a test force it
      // to fail, to exercise the abort-before-any-worker-starts path without touching junit.xml.
      'if (args.includes("--version")) {',
      '  console.log("Fixture Pest 1.0.0");',
      '  process.exit(Number(process.env.NIGHTSHIFT_TEST_VERSION_EXIT ?? "0"));',
      "}",
      'const junitIdx = args.indexOf("--log-junit");',
      'writeFileSync(args[junitIdx + 1], \'<testsuite><testcase name="t" class="FooTest"/></testsuite>\', "utf8");',
      "process.exit(0);",
      "",
    ].join("\n"),
    "utf8"
  );
  chmodSync(pestPath, 0o755);

  git(["add", "."], repoPath);
  git(["-c", "user.email=t@t.local", "-c", "user.name=T", "commit", "-q", "-m", "initial"], repoPath);
  return repoPath;
}

/** The run folders only: runsRoot also holds night-shift.log, shared by all runs. */
function listRuns(runsRoot: string): string[] {
  return readdirSync(runsRoot).filter((name) => name.startsWith("run-"));
}

const ENV_KEYS = [
  "OMEGA_MODEL",
  "TARGET_REPO_PATH",
  "RUN_HOURS",
  "MAX_USD",
  "NIGHTSHIFT_FAKE_MODEL",
  "TARGET_APP_SUBDIR",
  "NIGHTSHIFT_RUNS_ROOT",
  "NIGHTSHIFT_WORK_ROOT",
  "NIGHTSHIFT_QUEUE_DB_PATH",
] as const;

describe("failureBanner", () => {
  it("prints the halt reason and the last error text, cut to 5 lines", () => {
    const banner = failureBanner("run-1", "worker_halted", "role=fixer halted after 5 failures", "1\n2\n3\n4\n5\n6");
    expect(banner).toContain("run-1 FAILED (worker_halted)");
    expect(banner).toContain("Reason: role=fixer halted after 5 failures\nLast error: 1\n2\n3\n4\n5\n… [1 more lines]\n");
  });
});

describe("nightshift main (real child processes, --fake-model)", () => {
  let root: string;
  let targetRepoPath: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-e2e-"));
    targetRepoPath = createFixtureTargetRepo(root);
    savedEnv = {};
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    delete process.env.NIGHTSHIFT_TEST_VERSION_EXIT;
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it(
    "spawns real hunter and fixer processes, runs until the deadline, and stops gracefully",
    async () => {
      process.env.TARGET_REPO_PATH = targetRepoPath;
      // ~12s: generous enough for two tsx-cold-start child processes to finish start-up and run
      // at least one real round before the supervisor's 5s poll notices the deadline has passed.
      process.env.RUN_HOURS = String(12 / 3600);
      process.env.MAX_USD = "100";
      process.env.TARGET_APP_SUBDIR = "backend";
      process.env.NIGHTSHIFT_RUNS_ROOT = join(root, "runs");
      process.env.NIGHTSHIFT_WORK_ROOT = join(root, ".work");
      process.env.NIGHTSHIFT_QUEUE_DB_PATH = join(root, "state.sqlite");

      await main(["--fake-model"]); // the brief's own flag spelling, not just the env var

      const runsRoot = join(root, "runs");
      const runDirs = listRuns(runsRoot);
      expect(runDirs).toHaveLength(1);
      const runId = runDirs[0]!;

      const record = loadRun(runsRoot, runId);
      expect(record.status).toBe("stopped");
      expect(record.stopReason).toBe("deadline_reached");

      const events = readFileSync(join(runsRoot, runId, "events.jsonl"), "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { agent: string; type: string; detail: string });

      // the test command is logged once per role, whatever the number of rounds
      const withCommand = events.filter((e) => e.detail.includes("--log-junit"));
      expect(withCommand.map((e) => [e.type, e.detail.split(" ")[0]])).toEqual([
        ["round_template", "role=hunter"],
        ["round_template", "role=fixer"],
      ]);
      const humanLog = readFileSync(join(runsRoot, "night-shift.log"), "utf8");
      expect(humanLog).toContain(`run=${runId} run_started`);
      expect(humanLog).toContain(`run=${runId} run_stopped deadline_reached`);
      expect(humanLog).not.toMatch(/round_|cycle_|heartbeat/);

      expect(events.some((e) => e.agent === "supervisor" && e.type === "run_started")).toBe(true);
      expect(events.some((e) => e.agent === "hunter" && e.type === "worker_ready")).toBe(true);
      expect(events.some((e) => e.agent === "fixer" && e.type === "worker_ready")).toBe(true);
      // the real Hunter worker process actually ran at least one real round against the fake pest binary
      expect(events.some((e) => e.agent === "hunter" && e.type === "round_finished")).toBe(true);
      expect(events.some((e) => e.agent === "supervisor" && e.type === "run_stopped")).toBe(true);
      expect(events.filter((e) => e.type === "worker_crashed" || e.type === "cycle_error")).toEqual([]);
    },
    30_000
  );

  it(
    "--resume <run-id> reuses the same run and worktrees for the active time left, and stops at once when none is left",
    async () => {
      process.env.TARGET_REPO_PATH = targetRepoPath;
      process.env.RUN_HOURS = String(12 / 3600);
      process.env.MAX_USD = "100";
      process.env.TARGET_APP_SUBDIR = "backend";
      process.env.NIGHTSHIFT_RUNS_ROOT = join(root, "runs");
      process.env.NIGHTSHIFT_WORK_ROOT = join(root, ".work");
      process.env.NIGHTSHIFT_QUEUE_DB_PATH = join(root, "state.sqlite");

      await main(["--fake-model"]);

      const runsRoot = join(root, "runs");
      const [runId] = listRuns(runsRoot);
      const firstRecord = loadRun(runsRoot, runId!);
      expect(firstRecord.status).toBe("stopped");

      const readRunEvents = (): { agent: string; type: string; detail: string }[] =>
        readFileSync(join(runsRoot, runId!, "events.jsonl"), "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as { agent: string; type: string; detail: string });

      // all the active time is used up: says so and stops, without starting a worker
      await main(["--resume", runId!, "--fake-model"]);
      expect(loadRun(runsRoot, runId!).stopReason).toBe("deadline_reached");
      const afterUsedUp = readRunEvents();
      expect(afterUsedUp.find((e) => e.type === "run_resumed")?.detail).toContain("remainingHours=0.0000");
      expect(afterUsedUp.at(-1)).toMatchObject({ type: "run_stopped", detail: "deadline_reached" });
      const usedUpSession = afterUsedUp.slice(afterUsedUp.findIndex((e) => e.type === "run_resumed"));
      expect(usedUpSession.some((e) => e.type === "worker_started")).toBe(false);

      // as if the first leg had been stopped after 4 of its 12 seconds: 8 seconds are left
      writeFileSync(join(runsRoot, runId!, "run.json"), JSON.stringify({ ...firstRecord, activeSeconds: 4 }), "utf8");
      const resumedAt = Date.now();
      await main(["--resume", runId!, "--fake-model"]);

      // the same run id, with a new deadline for the time left, stopped again
      expect(listRuns(runsRoot)).toEqual([runId]);
      const secondRecord = loadRun(runsRoot, runId!);
      expect(Date.parse(secondRecord.deadlineAt) - resumedAt).toBeGreaterThanOrEqual(8_000);
      expect(Date.parse(secondRecord.deadlineAt) - resumedAt).toBeLessThan(10_000);
      expect(secondRecord.status).toBe("stopped");
      expect(secondRecord.activeSeconds).toBeGreaterThanOrEqual(12);

      const events = readRunEvents();
      expect(events.slice(afterUsedUp.length).some((e) => e.type === "worker_started")).toBe(true);
      expect(events.filter((e) => e.agent === "supervisor" && e.type === "run_started")).toHaveLength(1);
      expect(events.some((e) => e.agent === "supervisor" && e.type === "run_resumed")).toBe(true);
      // the worktree from the first leg is reused, not recreated: git worktree add would throw otherwise
      expect(events.filter((e) => e.agent === "supervisor" && e.type === "run_stopped")).toHaveLength(3);
    },
    60_000
  );

  it(
    "TARGET_APP_SUBDIR threads through real worker processes to a non-default app directory, " +
      "while the git worktree itself still sits at the repo root",
    async () => {
      const customRepoPath = createFixtureTargetRepo(root, "application", "fixture-drop-custom-subdir");
      process.env.TARGET_REPO_PATH = customRepoPath;
      process.env.RUN_HOURS = String(12 / 3600);
      process.env.MAX_USD = "100";
      process.env.TARGET_APP_SUBDIR = "application";
      process.env.NIGHTSHIFT_RUNS_ROOT = join(root, "runs");
      process.env.NIGHTSHIFT_WORK_ROOT = join(root, ".work");
      process.env.NIGHTSHIFT_QUEUE_DB_PATH = join(root, "state.sqlite");

      await main(["--fake-model"]);

      const runsRoot = join(root, "runs");
      const [runId] = listRuns(runsRoot);
      const record = loadRun(runsRoot, runId!);
      expect(record.status).toBe("stopped");

      // the worktree root is the whole git worktree (never subdir-scoped); only appPath
      // (worktree root + TARGET_APP_SUBDIR) is where composer.json/phpunit.xml/tests/vendor live.
      expect(existsSync(join(root, ".work", "hunter", "application", "phpunit.xml"))).toBe(true);
      expect(existsSync(join(root, ".work", "hunter", ".git"))).toBe(true); // the worktree itself, at the root
      expect(existsSync(join(root, ".work", "hunter", "backend"))).toBe(false); // never falls back to the default

      const events = readFileSync(join(runsRoot, runId!, "events.jsonl"), "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { agent: string; type: string });
      // the real Hunter worker process actually found and ran the fake pest binary under application/
      expect(events.some((e) => e.agent === "hunter" && e.type === "round_finished")).toBe(true);
    },
    30_000
  );

  it(
    "aborts before any worker starts when the startup smoke test fails (a broken test-runner binary)",
    async () => {
      process.env.TARGET_REPO_PATH = targetRepoPath;
      process.env.RUN_HOURS = String(12 / 3600);
      process.env.MAX_USD = "100";
      process.env.TARGET_APP_SUBDIR = "backend";
      process.env.NIGHTSHIFT_RUNS_ROOT = join(root, "runs");
      process.env.NIGHTSHIFT_WORK_ROOT = join(root, ".work");
      process.env.NIGHTSHIFT_QUEUE_DB_PATH = join(root, "state.sqlite");
      process.env.NIGHTSHIFT_TEST_VERSION_EXIT = "1"; // the fixture's own "pest --version" now fails

      await expect(main(["--fake-model"])).rejects.toThrow(/Startup smoke test failed/);

      const runsRoot = join(root, "runs");
      const [runId] = listRuns(runsRoot);
      const events = readFileSync(join(runsRoot, runId!, "events.jsonl"), "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { agent: string; type: string; detail: string });

      expect(events.some((e) => e.type === "startup_smoke_test_failed")).toBe(true);
      // no worker process was ever spawned: the check runs before the supervisor is even constructed
      expect(events.some((e) => e.type === "worker_ready")).toBe(false);
      expect(events.some((e) => e.type === "worker_started")).toBe(false);
    },
    15_000
  );
});
