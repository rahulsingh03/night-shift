#!/usr/bin/env node
import { loadConfig } from "../config/env.js";
import { runFixerStep } from "../fixer/regressionWatch.js";
import { isPastDeadline, loadRun } from "../supervisor/RunStore.js";
import { buildFixerResources } from "../supervisor/buildContexts.js";
import { WORKER_HALTED_EXIT_CODE } from "../supervisor/workerHalt.js";

/** Same limits as the Hunter: 3 connectivity failures in a row, or 5 infrastructure failures of any kind. */
const MAX_CONSECUTIVE_CONNECTIVITY_FAILURES = 3;
const MAX_CONSECUTIVE_INFRA_FAILURES = 5;

/** How long to wait before checking the queue again when nothing is claimable: a genuine idle wait, not padding. */
const IDLE_POLL_MS = 2_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

  const record = loadRun(config.runsRoot, runId);
  const resources = buildFixerResources(config, runId, record.baseCommit);
  resources.events.startHeartbeat();

  let stopRequested = false;
  const requestStop = (signal: string): void => {
    stopRequested = true;
    resources.events.write({ agent: "fixer", task: null, type: "stop_requested", detail: signal });
  };
  process.once("SIGTERM", () => requestStop("SIGTERM"));
  process.once("SIGINT", () => requestStop("SIGINT"));

  const shouldStop = (): boolean =>
    stopRequested || isPastDeadline(record, new Date()) || resources.spendLedger.totalUsd() >= config.maxUsd;

  resources.events.write({ agent: "fixer", task: null, type: "worker_ready", detail: `runId=${runId}` });
  let consecutiveInfra = 0;
  let consecutiveConnectivity = 0;
  try {
    while (!shouldStop()) {
      resources.context.queue.reclaimExpiredLeases();
      const result = await runFixerStep(resources.context);
      if (result.outcome === "infrastructure_failure") {
        consecutiveInfra += 1;
        consecutiveConnectivity = result.infrastructureKind === "connectivity" ? consecutiveConnectivity + 1 : 0;
        if (consecutiveConnectivity >= MAX_CONSECUTIVE_CONNECTIVITY_FAILURES || consecutiveInfra >= MAX_CONSECUTIVE_INFRA_FAILURES) {
          const reason = `halted after ${consecutiveInfra} consecutive infrastructure failures (${consecutiveConnectivity} database connectivity in a row): ${result.detail ?? "no detail"}`;
          resources.events.write({ agent: "fixer", task: null, type: "worker_halted", detail: reason });
          process.exitCode = WORKER_HALTED_EXIT_CODE;
          break;
        }
        await sleep(IDLE_POLL_MS * 2 ** (consecutiveInfra - 1));
        continue;
      }
      if (result.outcome !== "no_task") {
        consecutiveInfra = 0;
        consecutiveConnectivity = 0;
      } else {
        await sleep(IDLE_POLL_MS); // a genuine idle wait: nothing claimable, not fake busywork
      }
    }
  } finally {
    resources.events.write({ agent: "fixer", task: null, type: "worker_stopping", detail: "loop exited" });
    resources.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`fixerWorker: fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
