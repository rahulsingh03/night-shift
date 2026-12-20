import { join } from "node:path";
import type { NightShiftConfig } from "../config/env.js";
import { EventLog } from "../events/EventLog.js";
import { FakeFixerAgent, RealFixerAgent } from "../fixer/FixerAgent.js";
import type { FixerContext } from "../fixer/runFixer.js";
import { FakeHunterAgent, RealHunterAgent } from "../hunter/HunterAgent.js";
import type { HunterContext } from "../hunter/runHunter.js";
import { HunterTallyStore } from "../hunter/HunterTallyStore.js";
import { QueueStore } from "../queue/QueueStore.js";
import { PestRunner } from "../testrunner/PestRunner.js";
import { SpendLedger } from "./spendLedger.js";
import { runPathsFor, type RunPaths } from "./paths.js";

const DEFAULT_LEASE_MS = 10 * 60_000; // 10 minutes: long enough for 50 isolated + 10 full-suite runs

export interface BuiltWorkerResources {
  readonly paths: RunPaths;
  readonly queue: QueueStore;
  readonly events: EventLog;
  readonly spendLedger: SpendLedger;
  close(): void;
}

export interface HunterResources extends BuiltWorkerResources {
  readonly context: HunterContext;
  readonly tallies: HunterTallyStore;
}

export interface FixerResources extends BuiltWorkerResources {
  readonly context: FixerContext;
}

/** Builds every resource the Hunter worker process needs, for a given run and worktree. */
export function buildHunterResources(config: NightShiftConfig, runId: string): HunterResources {
  const paths = runPathsFor(config, runId);
  const queue = new QueueStore(paths.queueDbPath);
  const tallies = new HunterTallyStore(paths.hunterTallyDbPath);
  const events = EventLog.forRun(runId, "hunter", { runsRoot: config.runsRoot });
  const spendLedger = new SpendLedger(paths.spendLedgerPath);
  const runner = new PestRunner({ pestBinary: join(paths.hunterAppPath, "vendor", "bin", "pest") });

  const agent = config.fakeModel
    ? new FakeHunterAgent()
    : new RealHunterAgent({
        model: config.omegaModel as string, // loadConfig guarantees this is set unless fakeModel
        appPath: paths.hunterAppPath,
        store: queue,
        spendLedger,
        workerId: "hunter",
        maxTokensPerTask: config.maxTokensPerTask,
      });

  const context: HunterContext = { runner, cwd: paths.hunterAppPath, queue, tallies, agent, events };

  return {
    paths,
    queue,
    tallies,
    events,
    spendLedger,
    context,
    close: () => {
      queue.close();
      tallies.close();
      events.stopHeartbeat();
    },
  };
}

/** Builds every resource the Fixer worker process needs, for a given run and worktree. */
export function buildFixerResources(config: NightShiftConfig, runId: string, baseCommit: string, workerId = "fixer"): FixerResources {
  const paths = runPathsFor(config, runId);
  const queue = new QueueStore(paths.queueDbPath);
  const events = EventLog.forRun(runId, "fixer", { runsRoot: config.runsRoot });
  const spendLedger = new SpendLedger(paths.spendLedgerPath);
  const runner = new PestRunner({ pestBinary: join(paths.fixerAppPath, "vendor", "bin", "pest") });

  const agent = config.fakeModel
    ? new FakeFixerAgent()
    : new RealFixerAgent({
        model: config.omegaModel as string,
        appPath: paths.fixerAppPath,
        store: queue,
        spendLedger,
        workerId,
        maxTokensPerTask: config.maxTokensPerTask,
      });

  const context: FixerContext = {
    worktreePath: paths.fixerWorktreePath,
    appPath: paths.fixerAppPath,
    appSubdir: config.appSubdir,
    baseCommit,
    queue,
    runner,
    agent,
    events,
    workerId,
    leaseMs: DEFAULT_LEASE_MS,
  };

  return {
    paths,
    queue,
    events,
    spendLedger,
    context,
    close: () => {
      queue.close();
      events.stopHeartbeat();
    },
  };
}
