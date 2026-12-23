import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NightShiftEvent } from "../events/EventLog.js";
import { readEventLines } from "../events/readEvents.js";
import { globalLockPath, RunLock, runLockPath } from "../supervisor/runLock.js";
import { QueueStore } from "../queue/QueueStore.js";
import { createRun, loadRun } from "../supervisor/RunStore.js";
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
      'import { spawn } from "node:child_process";',
      'import { writeFileSync } from "node:fs";',
      "const args = process.argv.slice(2);",
      // The startup smoke test calls "<binary> --version"; a dedicated env var lets a test force it
      // to fail, to exercise the abort-before-any-worker-starts path without touching junit.xml.
      'if (args.includes("--version")) {',
      '  console.log("Fixture Pest 1.0.0");',
      '  process.exit(Number(process.env.NIGHTSHIFT_TEST_VERSION_EXIT ?? "0"));',
      "}",
      // Hangs with a child of its own, like a test that forks, and reports both pids.
      "if (process.env.NIGHTSHIFT_TEST_HANG_PIDS) {",
      '  const child = spawn("sleep", ["300"]);',
      "  writeFileSync(process.env.NIGHTSHIFT_TEST_HANG_PIDS, `${process.pid} ${child.pid}\\n`, 'utf8');",
      "  await new Promise(() => setInterval(() => {}, 1000));",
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
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
] as const;

it("--resume refuses a run id that is a path, before reading or changing anything", async () => {
  for (const runId of ["../outside", "/etc", "run-1/../../x", "..\\x"]) {
    await expect(main(["--resume", runId, "--fake-model"])).rejects.toThrow(/^--resume: .* is not a run id/);
  }
});

it("--override-model without --resume is refused", async () => {
  await expect(main(["--override-model", "--fake-model"])).rejects.toThrow(/only applies to --resume/);
});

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
    delete process.env.NIGHTSHIFT_TEST_HANG_PIDS;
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
      // the supervisor writes the HTML report itself when the run ends, and says where
      expect(humanLog).toContain(`run=${runId} report_ready path=file:///`);
      expect(events.filter((e) => e.type === "report_failed")).toEqual([]);
      expect(existsSync(join(runsRoot, runId, "report", "index.html"))).toBe(true);
      expect(readFileSync(join(runsRoot, "latest-report.html"), "utf8")).toContain(`url=${runId}/report/index.html`);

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
    "a 401 from the model provider (a local stub) fails the whole run at once: model_key_rejected, no restart, no key anywhere",
    async () => {
      const key = ["placeholder", "provider", "credential"].join("-");
      let calls = 0;
      const provider = createServer((_request, response) => {
        calls += 1;
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${key}` } }));
      });
      await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
      const runsRoot = join(root, "runs");
      Object.assign(process.env, {
        TARGET_REPO_PATH: targetRepoPath,
        TARGET_APP_SUBDIR: "backend",
        NIGHTSHIFT_RUNS_ROOT: runsRoot,
        NIGHTSHIFT_WORK_ROOT: join(root, ".work"),
        OMEGA_MODEL: "openai:gpt-4o-mini",
        OPENAI_API_KEY: key,
        OPENAI_BASE_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`,
      });
      for (const name of ["NIGHTSHIFT_FAKE_MODEL", "MAX_USD", "RUN_HOURS"]) delete process.env[name];

      // a run that already has a confirmed flaky test, so the Fixer calls the model straight away
      const baseCommit = git(["rev-parse", "HEAD"], targetRepoPath);
      createRun(runsRoot, { runId: "run-1", runHours: 0.02, maxUsd: 1, model: "openai:gpt-4o-mini", fakeModel: false, baseCommit, targetRepoPath });
      const queue = new QueueStore(join(runsRoot, "run-1", "queue.sqlite"));
      queue.registerCandidate("Tests\\FooTest::t");
      queue.confirmFlaky("Tests\\FooTest::t", { flakeRate: 0.2, category: "race", notes: "n" });
      queue.close();

      const previousExitCode = process.exitCode;
      try {
        await main(["--resume", "run-1"]);
        expect(process.exitCode).toBe(1);
      } finally {
        process.exitCode = previousExitCode;
        provider.closeAllConnections();
        provider.close();
      }

      expect(calls).toBe(1);
      expect(loadRun(runsRoot, "run-1").stopReason).toBe("model_key_rejected");
      const events = readEventLines(join(runsRoot, "run-1", "events.jsonl"));
      const failed = events.filter((e) => e.type === "run_failed");
      expect(failed).toHaveLength(1);
      expect(failed[0]!.detail).toMatch(/^reason=model_key_rejected role=fixer openai rejected the API key \(HTTP 401\): OPENAI_API_KEY /);
      expect(events.filter((e) => e.type === "worker_started")).toHaveLength(2);
      expect(events.some((e) => e.type === "worker_restarted")).toBe(false);
      for (const file of ["run-1/events.jsonl", "run-1/run.json", "run-1/morning-report.md", "night-shift.log"]) {
        expect(readFileSync(join(runsRoot, file), "utf8")).not.toContain(key);
      }
    },
    60_000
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
      // the run stops, then the supervisor writes its report: report_ready is the one event after run_stopped
      expect(afterUsedUp.at(-2)).toMatchObject({ type: "run_stopped", detail: "deadline_reached" });
      expect(afterUsedUp.at(-1)?.type).toBe("report_ready");
      const usedUpSession = afterUsedUp.slice(afterUsedUp.findIndex((e) => e.type === "run_resumed"));
      expect(usedUpSession.some((e) => e.type === "worker_started")).toBe(false);

      // as if the first leg had been stopped after 4 of its 12 seconds: 8 seconds are left
      writeFileSync(join(runsRoot, runId!, "run.json"), JSON.stringify({ ...firstRecord, activeSeconds: 4 }), "utf8");

      // a different current budget is refused, changing nothing
      const beforeRefusal = readFileSync(join(runsRoot, runId!, "run.json"), "utf8");
      process.env.MAX_USD = "50";
      await expect(main(["--resume", runId!, "--fake-model"])).rejects.toThrow(/MAX_USD 100 -> 50.*--override-model/s);
      expect(readFileSync(join(runsRoot, runId!, "run.json"), "utf8")).toBe(beforeRefusal);

      // nothing set at all, not even --fake-model: run.json supplies every setting
      delete process.env.MAX_USD;
      delete process.env.RUN_HOURS;
      delete process.env.NIGHTSHIFT_FAKE_MODEL;
      delete process.env.OMEGA_MODEL;
      const resumedAt = Date.now();
      await main(["--resume", runId!]);
      expect(loadRun(runsRoot, runId!)).toMatchObject({ fakeModel: true, maxUsd: 100, model: null });
      const workerSettings = readRunEvents().filter((e) => e.type === "config_resolved" && e.agent !== "supervisor").slice(-2);
      expect(workerSettings.map((e) => e.agent).sort((a, b) => a.localeCompare(b))).toEqual(["fixer", "hunter"]);
      const [one, two] = workerSettings.map((e) => e.detail.replace(/^role=\w+ /, ""));
      expect(one).toBe(two);
      expect(one).toContain(`model=none fakeModel=true maxUsd=100 runHours=${firstRecord.runHours}`);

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

  describe("with a supervisor in its own process, while a test is running", () => {
    let supervisor: ChildProcess;
    let runsRoot: string;
    let runId: string;
    let workerPids: number[];
    let testPids: number[];

    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const waitFor = async (what: string, condition: () => boolean, timeoutMs: number): Promise<void> => {
      const until = Date.now() + timeoutMs;
      while (!condition()) {
        if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    const runEvents = (): NightShiftEvent[] => readEventLines(join(runsRoot, runId, "events.jsonl"));
    const ofType = (type: string): NightShiftEvent[] => runEvents().filter((e) => e.type === type);

    beforeEach(async () => {
      runsRoot = join(root, "runs");
      const pidsPath = join(root, "hanging-test-pids");
      process.env.TARGET_REPO_PATH = targetRepoPath;
      process.env.RUN_HOURS = "1";
      process.env.MAX_USD = "100";
      process.env.TARGET_APP_SUBDIR = "backend";
      process.env.NIGHTSHIFT_RUNS_ROOT = runsRoot;
      process.env.NIGHTSHIFT_WORK_ROOT = join(root, ".work");
      process.env.NIGHTSHIFT_QUEUE_DB_PATH = join(root, "state.sqlite");
      process.env.NIGHTSHIFT_TEST_HANG_PIDS = pidsPath;
      workerPids = [];
      testPids = [];

      // main() directly, not the CLI file, so the developer's own .env is not read
      const cli = new URL("./nightshift.ts", import.meta.url).href;
      const script = `import { main } from ${JSON.stringify(cli)}; await main(["--fake-model"]);`;
      supervisor = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { stdio: "ignore" });

      await waitFor("the hanging test", () => existsSync(pidsPath) && readFileSync(pidsPath, "utf8").endsWith("\n"), 30_000);
      testPids = readFileSync(pidsPath, "utf8").trim().split(" ").map(Number);
      runId = listRuns(runsRoot)[0]!;
      await waitFor("both workers", () => ofType("worker_ready").length === 2, 30_000);
      workerPids = ofType("worker_started").map((e) => Number(/pid=(\d+)/.exec(e.detail)![1]));
    }, 60_000);

    afterEach(() => {
      for (const pid of [supervisor.pid!, ...workerPids, ...testPids]) if (isAlive(pid)) process.kill(pid, "SIGKILL");
    });

    it("SIGKILL on the supervisor: workers and their test processes exit within 10s; a new run or --resume is refused only until then", async () => {
      const everyone = [...workerPids, ...testPids];
      expect(everyone).toHaveLength(4);
      expect(everyone.every(isAlive)).toBe(true);

      for (const args of [["--resume", runId, "--fake-model"], ["--fake-model"]]) {
        const refusal: unknown = await main(args).catch((error: unknown) => error);
        expect(String(refusal)).toContain(`already running ${runId}: supervisor pid ${supervisor.pid}`);
        for (const pid of workerPids) expect(String(refusal)).toContain(`pid ${pid}`);
      }
      expect(listRuns(runsRoot)).toEqual([runId]); // the refused new run left no folder
      expect(ofType("run_resumed")).toEqual([]); // refused before touching the run

      supervisor.kill("SIGKILL");
      await waitFor("workers and tests to exit", () => !everyone.some(isAlive), 10_000);

      const orphaned = ofType("worker_orphaned");
      expect(orphaned.map((e) => e.agent).sort((a, b) => a.localeCompare(b))).toEqual(["fixer", "hunter"]);
      expect(orphaned.find((e) => e.agent === "hunter")!.detail).toContain(`killedTestPids=${testPids[0]}`);
      for (const path of [runLockPath(join(runsRoot, runId)), globalLockPath(join(root, ".work"))]) {
        expect(existsSync(path)).toBe(true); // left behind by the kill, but stale
        expect(() => RunLock.acquire(path, "run-next").release()).not.toThrow();
      }
    }, 30_000);

    it("SIGTERM on the supervisor: it waits for the busy workers, leaving no worker, test process or lock behind", async () => {
      const exited = new Promise((resolve) => supervisor.once("exit", resolve));
      supervisor.kill("SIGTERM");
      await exited;
      expect([...workerPids, ...testPids].filter(isAlive)).toEqual([]);
      expect(ofType("worker_orphaned")).toEqual([]);
      expect(existsSync(runLockPath(join(runsRoot, runId)))).toBe(false);
      expect(existsSync(globalLockPath(join(root, ".work")))).toBe(false);
      expect(loadRun(runsRoot, runId)).toMatchObject({ status: "stopped", stopReason: "signal" });
    }, 30_000);
  });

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
