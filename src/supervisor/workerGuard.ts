import type { EventLog } from "../events/EventLog.js";
import { killRunningChildren } from "../testrunner/spawnWithTimeout.js";
import type { WorkerRole } from "./Supervisor.js";

/** Set by the supervisor for its workers: the pid their parent must have. */
export const SUPERVISOR_PID_ENV = "NIGHTSHIFT_SUPERVISOR_PID";

const PARENT_CHECK_MS = 1_000;
/** Shorter than the supervisor's own 5s grace before SIGKILL, which would leave the test process running. */
const STOP_GRACE_MS = 4_000;

export interface WorkerGuardOptions {
  readonly role: WorkerRole;
  readonly events: EventLog;
  /** Last synchronous cleanup before a forced exit, e.g. giving a claimed task back. */
  readonly release?: () => void;
}

export interface WorkerGuard {
  /** After a stop request: exit on our own at the next clean point, or by force once the grace period is over. */
  exitWithinGrace(): void;
}

/**
 * Makes sure a worker never outlives its supervisor. Two independent signs of its death: the IPC
 * channel closes (at once, even on kill -9), or this process gets another parent (checked every
 * second). Either way: kill the running test process, log worker_orphaned, exit.
 */
export function guardWorker(options: WorkerGuardOptions): WorkerGuard {
  const supervisorPid = Number(process.env[SUPERVISOR_PID_ENV]) || process.ppid;
  let exiting = false;

  const forceExit = (type: string, why: string, exitCode: number): void => {
    if (exiting) return;
    exiting = true;
    const killed = killRunningChildren();
    try {
      options.release?.();
    } catch {
      // the lease expires by itself; exiting matters more
    }
    try {
      const detail = `role=${options.role} pid=${process.pid} ${why}; killedTestPids=${killed.join(",") || "none"}`;
      options.events.write({ agent: options.role, task: null, type, detail });
    } finally {
      process.exit(exitCode);
    }
  };

  const orphaned = (sign: string): void => forceExit("worker_orphaned", `supervisor pid=${supervisorPid} is gone (${sign})`, 1);
  const checkParent = (): void => {
    if (process.ppid !== supervisorPid) orphaned(`parent is now pid ${process.ppid}`);
  };

  process.once("disconnect", () => orphaned("IPC channel closed"));
  process.channel?.unref(); // the listener must not keep a finished worker alive
  checkParent();
  setInterval(checkParent, PARENT_CHECK_MS).unref();

  let stopTimer: NodeJS.Timeout | null = null;
  return {
    exitWithinGrace: () => {
      stopTimer ??= setTimeout(() => forceExit("worker_stopping", "forced: still busy when the stop grace period ended", 0), STOP_GRACE_MS).unref();
    },
  };
}
