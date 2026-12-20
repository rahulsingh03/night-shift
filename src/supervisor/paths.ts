import { join } from "node:path";
import type { NightShiftConfig } from "../config/env.js";

/** Every filesystem path one run touches, derived once from config + runId so nothing drifts. */
export interface RunPaths {
  readonly runDir: string;
  readonly eventsPath: string;
  readonly queueDbPath: string;
  readonly hunterTallyDbPath: string;
  readonly spendLedgerPath: string;
  readonly hunterWorktreePath: string;
  readonly fixerWorktreePath: string;
  readonly hunterAppPath: string;
  readonly fixerAppPath: string;
}

export function runPathsFor(config: Pick<NightShiftConfig, "runsRoot" | "workRoot" | "appSubdir">, runId: string): RunPaths {
  const runDir = join(config.runsRoot, runId);
  const hunterWorktreePath = join(config.workRoot, "hunter");
  const fixerWorktreePath = join(config.workRoot, "fixer");
  return {
    runDir,
    eventsPath: join(runDir, "events.jsonl"),
    queueDbPath: join(runDir, "queue.sqlite"),
    hunterTallyDbPath: join(runDir, "hunter-tallies.sqlite"),
    spendLedgerPath: join(runDir, "spend.jsonl"),
    hunterWorktreePath,
    fixerWorktreePath,
    hunterAppPath: join(hunterWorktreePath, config.appSubdir),
    fixerAppPath: join(fixerWorktreePath, config.appSubdir),
  };
}
