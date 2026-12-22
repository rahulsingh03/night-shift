import { execFileSync } from "node:child_process";
import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workRoot } from "../workspace/workRoot.js";

export interface LockedProcess {
  /** "supervisor", "hunter" or "fixer". */
  readonly name: string;
  readonly pid: number;
  /** When that process started, so a pid the OS has since given to another program is not mistaken for it. */
  readonly startedAt: string | null;
  /** The run it belongs to. Absent only in locks written by older versions. */
  readonly runId?: string;
}

/** ps rounds to the second, and Linux derives the time from the boot time, which can shift slightly. */
const START_TIME_TOLERANCE_MS = 2_000;

/** One session per run. */
export function runLockPath(runDir: string): string {
  return join(runDir, "run.lock");
}

/** One run at a time per work root: every run uses the same worktrees and test databases. */
export function globalLockPath(workRoot: string): string {
  return join(workRoot, "night-shift.lock");
}

function processStartTime(pid: number): string | null {
  try {
    const env = { LC_ALL: "C", TZ: "UTC" };
    const started = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { cwd: workRoot(), encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] });
    const at = Date.parse(`${started.trim()} UTC`);
    return Number.isNaN(at) ? null : new Date(at).toISOString();
  } catch {
    return null;
  }
}

function describeProcess(name: string, pid: number, runId: string): LockedProcess {
  return { name, pid, startedAt: processStartTime(pid), runId };
}

/** When the start time cannot be read, a process with that pid counts as the recorded one: refusing is the safe mistake. */
function isStillRunning(entry: LockedProcess): boolean {
  try {
    process.kill(entry.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  const startedAt = processStartTime(entry.pid);
  if (startedAt === null || entry.startedAt === null) return true;
  return Math.abs(Date.parse(startedAt) - Date.parse(entry.startedAt)) <= START_TIME_TOLERANCE_MS;
}

/** The processes a lock names that are still alive. Empty for a missing or unreadable lock. */
function liveProcesses(path: string): LockedProcess[] {
  let entries: LockedProcess[];
  try {
    entries = JSON.parse(readFileSync(path, "utf8")) as LockedProcess[];
  } catch {
    return [];
  }
  return entries.filter(isStillRunning);
}

export class RunLockedError extends Error {
  /** `requestedRunId` names the holder only when an older lock does not. */
  constructor(requestedRunId: string, readonly processes: readonly LockedProcess[]) {
    const named = processes.map((p) => `${p.name} pid ${p.pid}`).join(", ");
    super(
      `Night Shift is already running ${processes[0]?.runId ?? requestedRunId}: ${named}. ` +
        `Wait for it to finish, or stop it with: kill ${processes.map((p) => p.pid).join(" ")}`
    );
    this.name = "RunLockedError";
  }
}

/**
 * A pid file held by a run's supervisor, at {@link runLockPath} or {@link globalLockPath}. A lock left
 * behind by a kill -9 is stale once its processes are gone.
 */
export class RunLock {
  private entries: LockedProcess[];

  private constructor(
    private readonly path: string,
    private readonly runId: string
  ) {
    this.entries = [describeProcess("supervisor", process.pid, runId)];
  }

  /** Throws {@link RunLockedError} while the holder's supervisor or any of its workers is alive. */
  static acquire(path: string, runId: string): RunLock {
    const lock = new RunLock(path, runId);
    const tempPath = lock.writeTemp();
    try {
      for (;;) {
        try {
          linkSync(tempPath, lock.path); // atomic, and fails if a lock is already there
          return lock;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        const alive = liveProcesses(lock.path);
        if (alive.length > 0) throw new RunLockedError(runId, alive);
        lock.removeStale(runId);
      }
    } finally {
      rmSync(tempPath, { force: true });
    }
  }

  /** Records a role's worker process, replacing that role's previous one. */
  setWorker(role: string, pid: number): void {
    this.save([...this.entries.filter((entry) => entry.name !== role), describeProcess(role, pid, this.runId)]);
  }

  /** Drops the supervisor's hold; the file stays only if a worker is somehow still alive. */
  release(): void {
    const workers = this.entries.filter((entry) => entry.name !== "supervisor" && isStillRunning(entry));
    if (workers.length > 0) this.save(workers);
    else rmSync(this.path, { force: true });
  }

  /**
   * Moves the stale lock aside before deleting it. Another start may have replaced it with its own
   * since it was read; that one is put back, not deleted.
   */
  private removeStale(runId: string): void {
    const asidePath = `${this.path}.${process.pid}.stale`;
    try {
      renameSync(this.path, asidePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return; // already removed by another start
      throw error;
    }
    try {
      const alive = liveProcesses(asidePath);
      if (alive.length === 0) return;
      linkSync(asidePath, this.path);
      throw new RunLockedError(runId, alive);
    } finally {
      rmSync(asidePath, { force: true });
    }
  }

  private save(entries: LockedProcess[]): void {
    this.entries = entries;
    renameSync(this.writeTemp(), this.path);
  }

  private writeTemp(): string {
    const tempPath = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tempPath, `${JSON.stringify(this.entries, null, 2)}\n`, "utf8");
    return tempPath;
  }
}
