#!/usr/bin/env node
import { loadConfig } from "../config/env.js";
import { workerSettingsSummary } from "../config/runSettings.js";
import { configureWorkRoot } from "../workspace/workRoot.js";
import { runHuntLoop } from "../hunter/huntLoop.js";
import { isPastDeadline, loadRun } from "../supervisor/RunStore.js";
import { buildHunterResources } from "../supervisor/buildContexts.js";
import { guardWorker } from "../supervisor/workerGuard.js";
import { WORKER_HALTED_EXIT_CODE, WorkerHaltedError } from "../supervisor/workerHalt.js";

/**
 * The Hunter worker process. Spawned by the supervisor with NIGHTSHIFT_RUN_ID set; reads every
 * other setting from the environment via loadConfig(), per the brief's "model and budget settings
 * live in env" rule. Runs hunt cycles forever until the run's deadline, its spend cap, or a
 * SIGTERM/SIGINT from the supervisor says to stop — never padding: a cycle with nothing to confirm
 * still ran a real full-suite round, and the next cycle starts at once with a new seed.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const runId = process.env.NIGHTSHIFT_RUN_ID;
  if (!runId) {
    process.stderr.write("hunterWorker: NIGHTSHIFT_RUN_ID is required.\n");
    process.exitCode = 1;
    return;
  }

  configureWorkRoot(config.workRoot);
  const record = loadRun(config.runsRoot, runId);
  const resources = buildHunterResources(config, runId);
  resources.events.write({ agent: "hunter", task: null, type: "config_resolved", detail: workerSettingsSummary("hunter", config, record.deadlineAt) });
  resources.events.startHeartbeat();
  resources.context.soak?.start();

  const guard = guardWorker({ role: "hunter", events: resources.events });

  let stopRequested = false;
  const requestStop = (signal: string): void => {
    stopRequested = true;
    guard.exitWithinGrace();
    resources.events.write({ agent: "hunter", task: null, type: "stop_requested", detail: signal });
  };
  process.once("SIGTERM", () => requestStop("SIGTERM"));
  process.once("SIGINT", () => requestStop("SIGINT"));

  const shouldStop = (): boolean =>
    stopRequested || isPastDeadline(record, new Date()) || resources.spendLedger.totalUsd() >= config.maxUsd;

  resources.events.write({ agent: "hunter", task: null, type: "worker_ready", detail: `runId=${runId}` });
  try {
    await runHuntLoop(resources.context, Date.now(), shouldStop);
  } catch (error) {
    if (!(error instanceof WorkerHaltedError)) throw error;
    // Already logged as a "worker_halted" event by runHuntLoop itself; this exit code is the only
    // way to tell the supervisor (a separate OS process) not to restart this worker, since a normal
    // crash and a deliberate halt are otherwise indistinguishable from the outside.
    process.exitCode = WORKER_HALTED_EXIT_CODE;
  } finally {
    resources.events.write({ agent: "hunter", task: null, type: "worker_stopping", detail: "loop exited" });
    resources.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`hunterWorker: fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
