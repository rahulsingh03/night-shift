#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig, NIGHTSHIFT_PACKAGE_ROOT, redactedConfigSummary, resolveRunsRoot, type NightShiftConfig } from "../config/env.js";
import { resolveResumeSettings, runSettingsOf, workerEnv } from "../config/runSettings.js";
import { assertUnderWorkRoot, configureWorkRoot } from "../workspace/workRoot.js";
import { REPORT_ROLES, writeMorningReport } from "../report/morningReport.js";
import { reportAtRunEnd } from "../report/runEndReport.js";
import { notifyAtRunEnd } from "../report/runEndNotify.js";
import { loadRepoDotenv } from "../config/loadDotenv.js";
import { firstLines } from "../events/errorText.js";
import { EventLog } from "../events/EventLog.js";
import { isFailedStopReason, Supervisor, type WorkerRole } from "../supervisor/Supervisor.js";
import { checkWorkerContexts } from "../supervisor/workerContextCheck.js";
import { runRoleDbCanary } from "../supervisor/roleDbCanary.js";
import { roleEnv } from "../workspace/roleEnv.js";
import { worktreeEnv } from "../workspace/isolation.js";
import { createRun, generateRunId, loadRun, recordedSettings, resumeRun, runExists, saveRunSettings, type ResumedRun } from "../supervisor/RunStore.js";
import { selectConfiguredAdapter } from "../supervisor/buildContexts.js";
import { globalLockPath, RunLock, runLockPath } from "../supervisor/runLock.js";
import { SUPERVISOR_PID_ENV } from "../supervisor/workerGuard.js";
import { SpendLedger } from "../supervisor/spendLedger.js";
import { runPathsFor } from "../supervisor/paths.js";
import { redactSecrets } from "../testrunner/spawnWithTimeout.js";
import { resolvePinnedCommit, setupIsolatedWorkspaces } from "../workspace/isolation.js";
import { QueueStore } from "../queue/QueueStore.js";

const HERE = dirname(fileURLToPath(import.meta.url));
// This file runs two ways: as compiled dist/cli/nightshift.js (production: `node dist/...`), or
// directly as src/cli/nightshift.ts under tsx (dev: `npm run nightshift`, which is `tsx
// src/cli/nightshift.ts`). Workers must be launched the same way this process itself was, so a
// dev run's children also run their .ts source through tsx, and a built run's children run the
// compiled .js directly with plain node — never a mix of the two.
const RUNNING_FROM_TS = fileURLToPath(import.meta.url).endsWith(".ts");
const WORKER_EXTENSION = RUNNING_FROM_TS ? "ts" : "js";
const WORKER_SCRIPTS: Record<WorkerRole, string> = {
  hunter: join(HERE, `hunterWorker.${WORKER_EXTENSION}`),
  fixer: join(HERE, `fixerWorker.${WORKER_EXTENSION}`),
};
// tsx's loader, not its CLI: the CLI runs the script in a further child process, which would then be
// the worker's parent, survive the supervisor, and be the only one to receive the supervisor's SIGKILL.
const TSX_ARGS = RUNNING_FROM_TS ? ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href] : [];

/** The end-of-run message for a failed run: why it stopped and the last error, without opening a log. */
export function failureBanner(runId: string, stopReason: string | null, reason: string | null, lastError: string | null): string {
  return (
    `\n*** Night Shift run ${runId} FAILED (${stopReason ?? "unknown"}) ***\n` +
    `Reason: ${reason ?? "none recorded"}\n` +
    `Last error: ${firstLines(lastError ?? "none recorded")}\n` +
    `Full log: runs/${runId}/events.jsonl\n\n`
  );
}

/**
 * What the supervisor prints about the report: only the file:// path and the exact command that serves
 * it. It never starts a server itself; an unattended run must not leave a port open.
 */
export function runEndReportLines(runId: string, result: ReturnType<typeof reportAtRunEnd>): string[] {
  if (!result.ok) return [`HTML report not written (${result.reason}); logged as report_failed. Retry with npm run nightshift:report -- ${runId}`];
  return ["Report ready:", `  ${result.url}`, "To open it in a browser from any terminal:", `  npm run nightshift:report -- ${runId} --serve`];
}

function printRunEndReport(runId: string, result: ReturnType<typeof reportAtRunEnd>): void {
  for (const line of runEndReportLines(runId, result)) console.log(line);
}

/** The run's last steps: the HTML report, then (only if DISCORD_WEBHOOK_URL is set) the Discord message. Never throws. */
async function reportAndNotify(config: NightShiftConfig, env: NodeJS.ProcessEnv, runId: string, events: EventLog): Promise<void> {
  const report = reportAtRunEnd({ runsRoot: config.runsRoot, runId, env, nightShiftRoot: NIGHTSHIFT_PACKAGE_ROOT, workRoot: config.workRoot, events });
  printRunEndReport(runId, report);
  const notified = await notifyAtRunEnd({ runsRoot: config.runsRoot, runId, env, data: report.ok ? report.data : null, events });
  if (notified.status === "sent") console.log("Morning report posted to Discord.");
  else if (notified.status === "skipped") console.log(`${notified.reason}.`);
  else if (notified.status === "failed") console.log(`Discord message not sent (${notified.reason}); logged as notify_failed. Retry with npm run nightshift:notify.`);
}

interface ParsedArgs {
  readonly resumeRunId: string | null;
  readonly fakeModel: boolean;
  readonly overrideModel: boolean;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const resumeIndex = argv.indexOf("--resume");
  return {
    resumeRunId: resumeIndex === -1 ? null : (argv[resumeIndex + 1] ?? null),
    fakeModel: argv.includes("--fake-model"),
    overrideModel: argv.includes("--override-model"),
  };
}

/**
 * `npm run nightshift`, `npm run nightshift -- --resume <run-id>`, and `npm run nightshift --
 * --fake-model` (also settable as NIGHTSHIFT_FAKE_MODEL=1; the flag takes precedence when both are
 * given, since a flag the operator just typed should win over whatever the shell happened to have
 * set). Resolves or creates the run record, sets up (or reuses) Hunter's and Fixer's isolated
 * worktrees, then starts the supervisor, which spawns each role as its own OS process and enforces
 * the deadline and spend cap. Refuses to start or resume while another run's supervisor or workers
 * are alive, before creating or changing anything in a run folder. A resume uses the model, fake-model
 * mode, budget and hours saved in run.json; a different current value needs --override-model.
 */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);
  if (args.overrideModel && !args.resumeRunId) throw new Error("--override-model only applies to --resume <run-id>.");
  let env: NodeJS.ProcessEnv = { ...process.env, ...(args.fakeModel ? { NIGHTSHIFT_FAKE_MODEL: "1" } : {}) };

  const runId = args.resumeRunId ?? generateRunId();
  let overridden: readonly string[] = [];
  if (args.resumeRunId) {
    const runsRoot = resolveRunsRoot(env);
    if (!runExists(runsRoot, runId)) throw new Error(`--resume ${runId}: no such run in ${runsRoot}.`);
    ({ env, overridden } = resolveResumeSettings(runId, recordedSettings(loadRun(runsRoot, runId)), env, args.overrideModel));
  }
  const config = loadConfig(env);

  mkdirSync(config.workRoot, { recursive: true });
  configureWorkRoot(config.workRoot);
  const locks = [RunLock.acquire(globalLockPath(config.workRoot), runId)];
  try {
    if (!args.resumeRunId) {
      createRun(config.runsRoot, {
        runId,
        ...runSettingsOf(config),
        baseCommit: resolvePinnedCommit(config.targetRepoPath),
        targetRepoPath: config.targetRepoPath,
      });
    }
    // Still needed: the same run could be resumed with another work root, past the global lock.
    locks.push(RunLock.acquire(runLockPath(join(config.runsRoot, runId)), runId));
    if (args.resumeRunId) saveRunSettings(config.runsRoot, runId, runSettingsOf(config));
    const resumed = args.resumeRunId ? resumeRun(config.runsRoot, runId) : null;
    await runSession({ config, env: workerEnv(config, env, runId), runId, resumed, overridden, locks });
  } finally {
    for (const lock of locks) lock.release();
  }
}

interface Session {
  /** Resolved once, here in the supervisor. */
  readonly config: NightShiftConfig;
  /** The same config as the environment both workers get. */
  readonly env: NodeJS.ProcessEnv;
  readonly runId: string;
  readonly resumed: ResumedRun | null;
  readonly overridden: readonly string[];
  readonly locks: readonly RunLock[];
}

/** One session of a run, from its start or resume until it stops and every worker has exited. */
async function runSession({ config, env, runId, resumed, overridden, locks }: Session): Promise<void> {
  const record = loadRun(config.runsRoot, runId);
  const adapter = selectConfiguredAdapter(config);
  const events = EventLog.forRun(runId, "supervisor", { runsRoot: config.runsRoot });

  const activeTime = resumed
    ? ` remainingHours=${resumed.remainingHours.toFixed(4)} activeHours=${resumed.activeHours.toFixed(4)} runHours=${record.runHours} previousStop=${resumed.previousStopReason ?? "none recorded"} overridden=[${overridden.join("; ")}]`
    : "";
  events.write({
    agent: "supervisor",
    task: null,
    type: resumed ? "run_resumed" : "run_started",
    detail: `runId=${runId} model=${config.omegaModel ?? "none"} fakeModel=${config.fakeModel} maxUsd=${config.maxUsd} deadlineAt=${record.deadlineAt}${activeTime}`,
  });
  if (resumed?.remainingHours === 0) {
    events.write({ agent: "supervisor", task: null, type: "run_stopped", detail: "deadline_reached" });
    writeMorningReport(config.runsRoot, runId);
    await reportAndNotify(config, env, runId, events);
    console.log(
      `Night Shift run ${runId} stopped: deadline_reached. Nothing was resumed: its ${record.runHours} active hours are already used up ` +
        `(${resumed.activeHours.toFixed(2)} h run so far). Start a new run instead.`
    );
    return;
  }
  if (resumed) {
    console.log(`Resuming ${runId}: ${(resumed.remainingHours * 60).toFixed(1)} active minutes left, until ${record.deadlineAt}`);
    console.log(`Model: ${config.fakeModel ? "fake (no calls, no spend)" : config.omegaModel}; budget $${config.maxUsd} for the whole run.`);
    if (overridden.length > 0) console.log(`Changed by --override-model: ${overridden.join("; ")}`);
  }
  events.write({ agent: "supervisor", task: null, type: "config_resolved", detail: redactedConfigSummary(config) });

  const handles = setupIsolatedWorkspaces({
    targetRepoPath: config.targetRepoPath,
    workRoot: config.workRoot,
    nightShiftRoot: config.nightShiftRoot,
    protectedRepoPaths: config.protectedRepoPaths,
    clonePaths: config.targetClonePaths,
    baseCommit: record.baseCommit,
    dbPrefix: config.dbPrefix,
    cachePrefix: config.cachePrefix,
    redisPrefix: config.redisPrefix,
    queuePrefix: config.queuePrefix,
    appSubdir: config.appSubdir,
    dbHost: config.dbHost,
    dbPort: config.dbPort,
    redisHost: config.redisHost,
    redisPort: config.redisPort,
    adapter,
    events,
  });

  // The command is the same for every round but for its seed or test: logged here once per role, never per round.
  for (const { role, appPath } of handles) {
    const command = redactSecrets(adapter.describeTemplate?.(appPath) ?? `${adapter.name} adapter (no command template)`, roleEnv(role, config));
    const detail = `role=${role} cwd=${appPath} configuredDb=${worktreeEnv(role, config).dbDatabase} command=${command}`;
    events.write({ agent: "supervisor", task: null, type: "round_template", detail });
  }

  const paths = runPathsFor(config, runId);
  // Opened once here and closed immediately: node:sqlite's one-time switch to WAL mode needs a
  // brief exclusive lock, which two freshly spawned Hunter/Fixer processes racing to open the same
  // new file can collide on ("database is locked") even with busy_timeout set. Doing that one-time
  // setup serialized in the supervisor, before either worker opens its own connection, removes the
  // race entirely; every connection after this one only ever does ordinary reads/writes.
  new QueueStore(paths.queueDbPath).close();
  const spendLedger = new SpendLedger(paths.spendLedgerPath);

  // Before either worker starts: a fast "is the framework even runnable here" check per worktree
  // (e.g. "pest --version"), so a broken binary/cwd/PATH aborts the whole run with one clear
  // message instead of the Hunter discovering it one near-instant failed round at a time.
  // It runs in the worker's own context: config rebuilt from the exact env each worker is spawned
  // with, paths derived the way the worker derives them, so a supervisor/worker path mismatch (the
  // relative-path ENOENT of run-20261221-204501) fails here instead of hiding behind a check that
  // only ever saw the supervisor's own absolute paths.
  const expectedAppPaths = Object.fromEntries(handles.map((handle) => [handle.role, handle.appPath])) as Record<WorkerRole, string>;
  const workerChecks = await checkWorkerContexts({ childEnv: env, runId, expectedAppPaths, nightShiftRoot: config.nightShiftRoot, adapter });
  for (const check of workerChecks) {
    if (!check.ok) {
      const detail = `role=${check.role} appPath=${check.workerAppPath}: ${check.detail}`;
      events.write({ agent: "supervisor", task: null, type: "startup_smoke_test_failed", detail });
      throw new Error(`Startup smoke test failed (${adapter.name} adapter): ${detail}`);
    }
  }

  // Per-role database bootstrap + canary, for a Laravel target only (an artisan file in appPath):
  // creates nightshift_test_<role> if missing, then reads back, inside the worktree and with the
  // role's exact child env, which database and Redis DB the app really uses. A role whose database
  // is not its own halts the run here, before any worker starts.
  for (const handle of handles) {
    if (adapter.name !== "pest" || !existsSync(join(handle.appPath, "artisan"))) {
      events.write({ agent: "supervisor", task: null, type: "db_canary_skipped", detail: `role=${handle.role} reason=not a Laravel app (no artisan in ${handle.appPath})` });
      continue;
    }
    const expected = worktreeEnv(handle.role, config);
    const canary = await runRoleDbCanary({
      role: handle.role,
      appPath: handle.appPath,
      childEnv: roleEnv(handle.role, config),
      expectedDatabase: expected.dbDatabase,
      expectedRedisDb: expected.redisDb,
    });
    if (!canary.ok) {
      const detail = `role=${handle.role} appPath=${handle.appPath}: ${canary.detail}`;
      events.write({ agent: "supervisor", task: null, type: "db_canary_failed", detail });
      throw new Error(`Database canary failed: ${detail}`);
    }
    events.write({ agent: "supervisor", task: null, type: "db_canary_passed", detail: `role=${handle.role} ${canary.detail}` });
  }

  const workerExits: Promise<void>[] = [];
  const supervisor = new Supervisor({
    runsRoot: config.runsRoot,
    runId,
    spendLedger,
    events,
    loadRunRecord: () => loadRun(config.runsRoot, runId),
    spawn: (role) => {
      // stderr is piped (and still echoed) so the supervisor can log a crash's last error message.
      // The IPC channel carries no messages: it closing tells the worker this process is gone.
      const child = spawn(process.execPath, [...TSX_ARGS, WORKER_SCRIPTS[role]], {
        cwd: assertUnderWorkRoot(config.workRoot),
        env: { ...env, [SUPERVISOR_PID_ENV]: String(process.pid) },
        stdio: ["inherit", "inherit", "pipe", "ipc"],
      });
      if (child.pid !== undefined) for (const lock of locks) lock.setWorker(role, child.pid);
      workerExits.push(new Promise((resolve) => child.once("exit", () => resolve())));
      child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
      return child;
    },
  });

  let stopping = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    supervisor.stop("signal");
    process.once("exit", () => process.kill(process.pid, signal));
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  supervisor.start();
  await supervisor.waitUntilStopped();
  await Promise.all(workerExits); // bounded: a worker still busy gets SIGKILL after the grace period
  const report = writeMorningReport(config.runsRoot, runId);
  const health = REPORT_ROLES.map((role) => `${role}: ${report.workers[role].crashes} crashes, ${report.workers[role].restarts} restarts`);
  console.log(`Morning report: runs/${runId}/morning-report.md (${health.join("; ")})`);
  // Never throws: a report or notification that fails is only logged (report_failed, notify_failed), and the exit status below is unchanged.
  await reportAndNotify(config, env, runId, events);
  const stopReason = supervisor.getStopReason();
  if (isFailedStopReason(stopReason)) {
    process.stderr.write(failureBanner(runId, stopReason, supervisor.getFailureDetail(), supervisor.getLastError()));
    process.exitCode = 1;
    return;
  }
  console.log(`Night Shift run ${runId} stopped: ${stopReason ?? "unknown"}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  loadRepoDotenv(); // real env vars win; workers inherit the merged env through spawn
  main().catch((error: unknown) => {
    process.stderr.write(`nightshift: fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
