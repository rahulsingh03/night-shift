import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { NightShiftConfig } from "../config/env.js";

/**
 * What a run id may look like (Night Shift makes ids like run-20261222-161000): letters, digits,
 * '.', '_' and '-', starting with a letter or digit. So never '/', '\', NUL, '%', a leading dot or
 * an absolute path; '..' is refused separately.
 */
export const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_RUN_ID_LENGTH = 128;

/** Why `runId` is not a run id, or null when it is one. Safe to print: the id is quoted and cut short. */
export function runIdProblem(runId: string): string | null {
  if (runId.length > 0 && runId.length <= MAX_RUN_ID_LENGTH && RUN_ID_PATTERN.test(runId) && !runId.includes("..")) return null;
  return `${JSON.stringify(runId.slice(0, 80))} is not a run id (expected e.g. run-20261222-161000)`;
}

/**
 * The folder of run `runId`: always exactly one level inside `runsRoot`. For ids that come from
 * outside (command-line arguments, possibly typed by a model): refuses anything that is not a run id
 * and a run folder that is a symlink leading out of the runs folder. Throws with a printable reason.
 */
export function resolveRunDir(runsRoot: string, runId: string): string {
  const problem = runIdProblem(runId);
  if (problem) throw new Error(problem);
  if (!isAbsolute(runsRoot)) throw new Error("the runs folder must be an absolute path");
  const root = resolve(runsRoot);
  const runDir = resolve(root, runId);
  if (dirname(runDir) !== root) throw new Error(`${runId} is not a folder directly inside the runs folder`);
  if (existsSync(runDir) && dirname(realpathSync(runDir)) !== realpathSync(root)) {
    throw new Error(`${runId} leads outside the runs folder (a symlink); refused`);
  }
  return runDir;
}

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
  const problem = runIdProblem(runId);
  if (problem) throw new Error(`runPathsFor: ${problem}.`);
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
