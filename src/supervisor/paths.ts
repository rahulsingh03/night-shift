import { isAbsolute, join } from "node:path";
import type { NightShiftConfig } from "../config/env.js";

/** Every filesystem path one run touches, derived once from config + runId so nothing drifts. */
export interface RunPaths {
  readonly runDir: string;
  readonly eventsPath: string;
  readonly queueDbPath: string;
  readonly hunterTallyDbPath: string;
  readonly spendLedgerPath: string;
  /** The Fixer's cached full-suite baseline (known_broken tests) for this run. */
  readonly fixerBaselinePath: string;
  /** The diff of every Fixer attempt that changed something. */
  readonly attemptsDir: string;
  readonly hunterWorktreePath: string;
  readonly fixerWorktreePath: string;
  readonly hunterAppPath: string;
  readonly fixerAppPath: string;
}

/**
 * Every path returned is absolute, because runsRoot and workRoot must already be (loadConfig
 * resolves them). A relative root is refused outright rather than joined: a relative cwd handed to
 * a worker that spawns pest with that cwd *and* a cwd-relative binary path resolves the binary
 * twice, which is the ENOENT run-20261221-204501's Hunter halted on.
 */
export function runPathsFor(config: Pick<NightShiftConfig, "runsRoot" | "workRoot" | "appSubdir">, runId: string): RunPaths {
  for (const [name, value] of [["runsRoot", config.runsRoot], ["workRoot", config.workRoot]] as const) {
    if (!isAbsolute(value)) {
      throw new Error(`runPathsFor: ${name} must be absolute (loadConfig resolves it); got "${value}".`);
    }
  }
  const runDir = join(config.runsRoot, runId);
  const hunterWorktreePath = join(config.workRoot, "hunter");
  const fixerWorktreePath = join(config.workRoot, "fixer");
  return {
    runDir,
    eventsPath: join(runDir, "events.jsonl"),
    queueDbPath: join(runDir, "queue.sqlite"),
    hunterTallyDbPath: join(runDir, "hunter-tallies.sqlite"),
    spendLedgerPath: join(runDir, "spend.jsonl"),
    fixerBaselinePath: join(runDir, "fixer-baseline.json"),
    attemptsDir: join(runDir, "attempts"),
    hunterWorktreePath,
    fixerWorktreePath,
    hunterAppPath: join(hunterWorktreePath, config.appSubdir),
    fixerAppPath: join(fixerWorktreePath, config.appSubdir),
  };
}
