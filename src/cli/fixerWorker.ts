#!/usr/bin/env node
import { loadConfig } from "../config/env.js";
import { workerSettingsSummary } from "../config/runSettings.js";
import { configureWorkRoot } from "../workspace/workRoot.js";
import { runFixLoop } from "../fixer/fixLoop.js";
import { isPastDeadline, loadRun } from "../supervisor/RunStore.js";
import { buildFixerResources } from "../supervisor/buildContexts.js";
import { guardWorker } from "../supervisor/workerGuard.js";
import { WorkerHaltedError } from "../supervisor/workerHalt.js";

/**
 * The Fixer worker process. Spawned by the supervisor with NIGHTSHIFT_RUN_ID set; every other
 * setting comes from the environment via loadConfig(). Reclaims expired leases before every claim
 * attempt, so a Fixer that was itself killed mid-task leaves its task reclaimable by the very next
 * worker (this one restarted, or another), never stuck in "fixing" forever.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const runId = process.env.NIGHTSHIFT_RUN_ID;
  if (!runId) {
    process.stderr.write("fixerWorker: NIGHTSHIFT_RUN_ID is required.\n");
    process.exitCode = 1;
    return;
  }

  configureWorkRoot(config.workRoot);
  const record = loadRun(config.runsRoot, runId);
  const resources = buildFixerResources(config, runId, record.baseCommit);
  resources.events.write({ agent: "fixer", task: null, type: "config_resolved", detail: workerSettingsSummary("fixer", config, record.deadlineAt) });
  resources.events.startHeartbeat();

  const { queue, workerId } = resources.context;
  const guard = guardWorker({ role: "fixer", events: resources.events, release: () => queue.releaseHeldBy(workerId) });

  let stopRequested = false;
  const requestStop = (signal: string): void => {
    stopRequested = true;
    guard.exitWithinGrace();
    resources.events.write({ agent: "fixer", task: null, type: "stop_requested", detail: signal });
  };
  process.once("SIGTERM", () => requestStop("SIGTERM"));
  process.once("SIGINT", () => requestStop("SIGINT"));

  const shouldStop = (): boolean =>
    stopRequested || isPastDeadline(record, new Date()) || resources.spendLedger.totalUsd() >= config.maxUsd;

  resources.events.write({ agent: "fixer", task: null, type: "worker_ready", detail: `runId=${runId}` });
  try {
    await runFixLoop(resources.context, shouldStop);
  } catch (error) {
    if (!(error instanceof WorkerHaltedError)) throw error;
    process.exitCode = error.exitCode; // already logged as worker_halted; tells the supervisor not to restart
  } finally {
    resources.events.write({ agent: "fixer", task: null, type: "worker_stopping", detail: "loop exited" });
    resources.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`fixerWorker: fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
