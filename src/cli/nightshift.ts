#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config/env.js";
import { EventLog } from "../events/EventLog.js";
import { Supervisor, type WorkerRole } from "../supervisor/Supervisor.js";
import { createRun, generateRunId, loadRun, runExists } from "../supervisor/RunStore.js";
import { selectConfiguredAdapter } from "../supervisor/buildContexts.js";
import { SpendLedger } from "../supervisor/spendLedger.js";
import { runPathsFor } from "../supervisor/paths.js";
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
const TSX_CLI_PATH = RUNNING_FROM_TS ? createRequire(import.meta.url).resolve("tsx/cli") : null;

interface ParsedArgs {
  readonly resumeRunId: string | null;
  readonly fakeModel: boolean;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const resumeIndex = argv.indexOf("--resume");
  return {
    resumeRunId: resumeIndex === -1 ? null : (argv[resumeIndex + 1] ?? null),
    fakeModel: argv.includes("--fake-model"),
  };
}

/**
 * `npm run nightshift`, `npm run nightshift -- --resume <run-id>`, and `npm run nightshift --
 * --fake-model` (also settable as NIGHTSHIFT_FAKE_MODEL=1; the flag takes precedence when both are
 * given, since a flag the operator just typed should win over whatever the shell happened to have
 * set). Resolves or creates the run record, sets up (or reuses) Hunter's and Fixer's isolated
 * worktrees, then starts the supervisor, which spawns each role as its own OS process and enforces
 * the deadline and spend cap.
 */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);
  if (args.fakeModel) process.env.NIGHTSHIFT_FAKE_MODEL = "1";
  const config = loadConfig();

  let runId: string;
  if (args.resumeRunId) {
    runId = args.resumeRunId;
    if (!runExists(config.runsRoot, runId)) {
      throw new Error(`--resume ${runId}: no such run in ${config.runsRoot}.`);
    }
  } else {
    runId = generateRunId();
    const baseCommit = resolvePinnedCommit(config.targetRepoPath);
    createRun(config.runsRoot, {
      runId,
      runHours: config.runHours,
      maxUsd: config.maxUsd,
      baseCommit,
      targetRepoPath: config.targetRepoPath,
      fakeModel: config.fakeModel,
    });
  }

  const record = loadRun(config.runsRoot, runId);
  const adapter = selectConfiguredAdapter(config);
  const events = EventLog.forRun(runId, "supervisor", { runsRoot: config.runsRoot });

  events.write({
    agent: "supervisor",
    task: null,
    type: args.resumeRunId ? "run_resumed" : "run_started",
    detail: `runId=${runId} fakeModel=${config.fakeModel} maxUsd=${config.maxUsd} deadlineAt=${record.deadlineAt}`,
  });

  const handles = setupIsolatedWorkspaces({
    targetRepoPath: config.targetRepoPath,
    workRoot: config.workRoot,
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
  for (const handle of handles) {
    const check = await adapter.checkAvailable(handle.appPath);
    if (!check.ok) {
      const detail = `role=${handle.role} appPath=${handle.appPath}: ${check.detail}`;
      events.write({ agent: "supervisor", task: null, type: "startup_smoke_test_failed", detail });
      throw new Error(`Startup smoke test failed (${adapter.name} adapter): ${detail}`);
    }
  }

  const supervisor = new Supervisor({
    runsRoot: config.runsRoot,
    runId,
    spendLedger,
    events,
    loadRunRecord: () => loadRun(config.runsRoot, runId),
    spawn: (role) => {
      const args = TSX_CLI_PATH ? [TSX_CLI_PATH, WORKER_SCRIPTS[role]] : [WORKER_SCRIPTS[role]];
      const child = spawn(process.execPath, args, {
        env: { ...process.env, NIGHTSHIFT_RUN_ID: runId },
        stdio: "inherit",
      });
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
  console.log(`Night Shift run ${runId} stopped: ${supervisor.getStopReason() ?? "unknown"}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    process.stderr.write(`nightshift: fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
