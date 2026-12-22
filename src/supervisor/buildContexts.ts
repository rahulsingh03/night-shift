import { existsSync } from "node:fs";
import { join } from "node:path";
import type { NightShiftConfig } from "../config/env.js";
import { EventLog } from "../events/EventLog.js";
import { FakeFixerAgent, RealFixerAgent } from "../fixer/FixerAgent.js";
import type { FixerContext } from "../fixer/runFixer.js";
import { FakeHunterAgent, RealHunterAgent } from "../hunter/HunterAgent.js";
import type { HunterContext } from "../hunter/runHunter.js";
import { HunterTallyStore } from "../hunter/HunterTallyStore.js";
import { SoakMonitor } from "../hunter/soak.js";
import { humanLogPath } from "../events/humanLog.js";
import { QueueStore } from "../queue/QueueStore.js";
import { selectAdapter } from "../adapters/selectAdapter.js";
import type { TestFrameworkAdapter } from "../adapters/types.js";
import { SpendLedger } from "./spendLedger.js";
import { runPathsFor, type RunPaths } from "./paths.js";
import { resetRoleState } from "./roleStateReset.js";
import { ensureWorktreeIntegrity, worktreeEnv } from "../workspace/isolation.js";
import { roleEnv } from "../workspace/roleEnv.js";
import { cloneTargetAssets } from "../workspace/cloneAssets.js";

/**
 * Builds the one TestFrameworkAdapter a run's Hunter and Fixer share, from TARGET_ADAPTER (default
 * "auto"): Pest for Drop and any Pest/PHPUnit target, pytest, or a configured generic command. Both
 * worker processes call this independently (each is spawned as its own OS process and has no
 * memory shared with the other), so detection runs twice per run, which is cheap (a handful of
 * `existsSync` calls) compared to the cost of a wrong guess silently drifting between them.
 */
export function selectConfiguredAdapter(config: NightShiftConfig): TestFrameworkAdapter {
  return selectAdapter({
    targetAdapter: config.targetAdapter,
    targetRepoPath: config.targetRepoPath,
    appSubdir: config.appSubdir,
    targetTestCommand: config.targetTestCommand,
    targetJunitPath: config.targetJunitPath,
  });
}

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
  const runner = selectConfiguredAdapter(config);
  const childEnv = roleEnv("hunter", config);

  const agent = config.fakeModel
    ? new FakeHunterAgent()
    : new RealHunterAgent({
        model: config.omegaModel as string, // loadConfig guarantees this is set unless fakeModel
        appPath: paths.hunterAppPath,
        childEnv,
        store: queue,
        spendLedger,
        workerId: "hunter",
        maxTokensPerTask: config.maxTokensPerTask,
      });

  const soak = new SoakMonitor({
    queue,
    tallies,
    events,
    eventsPath: paths.eventsPath,
    logPath: humanLogPath(config.runsRoot),
    runId,
  });
  const context: HunterContext = {
    soak,
    runner,
    cwd: paths.hunterAppPath,
    queue,
    tallies,
    agent,
    events,
    configuredDbName: worktreeEnv("hunter", config).dbDatabase,
    childEnv,
    // Laravel targets only (same rule as the startup DB canary): migrate:fresh + FLUSHDB on the
    // Hunter's own database and Redis DB before each suspected-flaky test's confirmation reruns.
    ...(runner.name === "pest" && existsSync(join(paths.hunterAppPath, "artisan"))
      ? {
          resetState: () => {
            const expected = worktreeEnv("hunter", config);
            return resetRoleState({
              appPath: paths.hunterAppPath,
              childEnv,
              expectedDatabase: expected.dbDatabase,
              expectedRedisDb: expected.redisDb,
            });
          },
        }
      : {}),
  };

  return {
    paths,
    queue,
    tallies,
    events,
    spendLedger,
    context,
    close: () => {
      soak.stop();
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
  const runner = selectConfiguredAdapter(config);
  const childEnv = roleEnv("fixer", config);

  const agent = config.fakeModel
    ? new FakeFixerAgent()
    : new RealFixerAgent({
        model: config.omegaModel as string,
        appPath: paths.fixerAppPath,
        childEnv,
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
    cheatPatterns: runner.cheatPatterns(),
    childEnv,
    baseline: { cachePath: paths.fixerBaselinePath },
    preservedPaths: config.targetClonePaths,
    ensureWorkspaceIntegrity: () => {
      const repaired = [
        ...ensureWorktreeIntegrity(paths.fixerAppPath, worktreeEnv("fixer", config), {
          targetRepoPath: config.targetRepoPath,
          appSubdir: config.appSubdir,
          dbHost: config.dbHost,
          dbPort: config.dbPort,
          redisHost: config.redisHost,
          redisPort: config.redisPort,
        }),
      ];
      if (config.targetClonePaths.length > 0) {
        const clone = cloneTargetAssets({
          targetRepoPath: config.targetRepoPath,
          worktreePath: paths.fixerWorktreePath,
          clonePaths: config.targetClonePaths,
        });
        repaired.push(...clone.cloned);
      }
      return repaired;
    },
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
