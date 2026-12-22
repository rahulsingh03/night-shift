import type { EventLog } from "../events/EventLog.js";
import { isPastDeadline, markRunStopped, type RunRecord } from "./RunStore.js";
import type { SpendLedger } from "./spendLedger.js";
import { WORKER_HALTED_EXIT_CODE } from "./workerHalt.js";

export type WorkerRole = "hunter" | "fixer";

/** The minimal shape of a child process the Supervisor needs; node:child_process's ChildProcess satisfies it. */
export interface SupervisedProcess {
  readonly pid?: number | undefined;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export interface SupervisorOptions {
  readonly runsRoot: string;
  readonly runId: string;
  readonly spendLedger: SpendLedger;
  readonly events: EventLog;
  /** Starts (or restarts) one role's worker process. Called once per role at start(), and again on an unexpected exit. */
  readonly spawn: (role: WorkerRole) => SupervisedProcess;
  /** Checked on every deadline/budget poll; returns the current run record (so a resumed run's fixed deadline applies). */
  readonly loadRunRecord: () => RunRecord;
  /** How often to poll the deadline/budget/backoff state, in ms. */
  readonly pollIntervalMs?: number;
  /** Base backoff before the first restart; doubles each consecutive crash, capped at maxBackoffMs. */
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  /** Consecutive crashes (with no successful run in between) before giving up on a role entirely. */
  readonly maxConsecutiveCrashes?: number;
  readonly clock?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_MAX_CONSECUTIVE_CRASHES = 5;
/** Grace period between SIGTERM and SIGKILL when stopping a worker that does not exit on its own. */
const KILL_GRACE_MS = 5_000;

export type StopReason = "deadline_reached" | "budget_exhausted" | "worker_exhausted" | "worker_halted" | "signal" | "manual";

/** Stop reasons that mean the run failed (a role is gone for good), not that it finished: exit non-zero. */
export const FAILED_STOP_REASONS: readonly StopReason[] = ["worker_halted", "worker_exhausted"];

export function isFailedStopReason(reason: StopReason | null): boolean {
  return reason !== null && FAILED_STOP_REASONS.includes(reason);
}

interface RoleState {
  process: SupervisedProcess | null;
  consecutiveCrashes: number;
  backoffTimer: unknown;
}

/**
 * Runs Hunter and Fixer as separate OS processes with distinct worker ids, restarts a crashed
 * worker with exponential backoff, and stops the whole run — gracefully, with a logged reason —
 * once the run's fixed deadline passes or its spend ledger reaches the budget cap. Nothing here
 * ever pads idle time: the poll interval only checks stop conditions, and a role's own worker loop
 * decides what work (if any) to do between polls.
 */
export class Supervisor {
  private readonly roles: Record<WorkerRole, RoleState> = {
    hunter: { process: null, consecutiveCrashes: 0, backoffTimer: null },
    fixer: { process: null, consecutiveCrashes: 0, backoffTimer: null },
  };
  private stopping = false;
  private pollTimer: unknown = null;
  private stopReason: StopReason | null = null;
  private failureDetail: string | null = null;
  private readonly clock: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private resolveStopped: (() => void) | null = null;
  private readonly stopped: Promise<void>;

  constructor(private readonly options: SupervisorOptions) {
    this.clock = options.clock ?? Date.now;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.stopped = new Promise((resolve) => {
      this.resolveStopped = resolve;
    });
  }

  /** Starts both workers and the deadline/budget poll. Call once. */
  start(): void {
    this.spawnRole("hunter");
    this.spawnRole("fixer");
    this.schedulePoll();
  }

  /** Resolves once the supervisor has stopped (deadline, budget, a crashed-out role, or stop()). */
  waitUntilStopped(): Promise<void> {
    return this.stopped;
  }

  getStopReason(): StopReason | null {
    return this.stopReason;
  }

  /** Why the run failed (the run_failed event's detail), or null if it did not fail. */
  getFailureDetail(): string | null {
    return this.failureDetail;
  }

  /** Logs run_failed with the reason, then stops every remaining worker. */
  private failRun(reason: StopReason, detail: string): void {
    if (this.stopping) return;
    this.failureDetail = detail;
    this.options.events.write({ agent: "supervisor", task: null, type: "run_failed", detail: `reason=${reason} ${detail}` });
    this.stop(reason);
  }

  /** Checks deadline and budget right now, without waiting for the next poll tick. Exposed for tests. */
  checkNow(): void {
    if (this.stopping) return;
    const record = this.options.loadRunRecord();
    if (isPastDeadline(record, new Date(this.clock()))) {
      this.stop("deadline_reached");
      return;
    }
    if (this.options.spendLedger.totalUsd() >= record.maxUsd) {
      this.stop("budget_exhausted");
    }
  }

  private schedulePoll(): void {
    if (this.stopping) return;
    this.pollTimer = this.setTimer(() => {
      this.checkNow();
      if (!this.stopping) this.schedulePoll();
    }, this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  }

  private spawnRole(role: WorkerRole): void {
    const state = this.roles[role];
    const proc = this.options.spawn(role);
    state.process = proc;
    this.options.events.write({ agent: "supervisor", task: null, type: "worker_started", detail: `role=${role} pid=${proc.pid ?? "?"}` });

    proc.on("exit", (code, signal) => {
      state.process = null;
      if (this.stopping) return; // an expected stop; not a crash, no restart

      const clean = code === 0;
      this.options.events.write({
        agent: "supervisor",
        task: null,
        type: "worker_exited",
        detail: `role=${role} code=${code ?? "null"} signal=${signal ?? "null"} clean=${clean}`,
      });

      if (code === WORKER_HALTED_EXIT_CODE) {
        // The worker itself already logged why (a "worker_halted" event, in its own agent's log
        // lines): it gave up deliberately and must never be restarted, unlike an ordinary crash.
        // A run with one role permanently gone is not a degraded run but a failed one: carrying on
        // with the other role idle (run-20261221-204501's Fixer heartbeated for 4.5 minutes with
        // nothing to do) only hides the failure, so stop everything now.
        this.options.events.write({
          agent: "supervisor",
          task: null,
          type: "worker_not_restarted",
          detail: `role=${role} halted deliberately; will not be restarted`,
        });
        this.failRun("worker_halted", `role=${role} halted permanently (exit ${WORKER_HALTED_EXIT_CODE}); see its worker_halted event`);
        return;
      }

      if (clean) {
        state.consecutiveCrashes = 0;
        this.spawnRole(role); // a worker loop that returned on its own still has more work to do
        return;
      }

      state.consecutiveCrashes += 1;
      const maxCrashes = this.options.maxConsecutiveCrashes ?? DEFAULT_MAX_CONSECUTIVE_CRASHES;
      if (state.consecutiveCrashes > maxCrashes) {
        this.options.events.write({
          agent: "supervisor",
          task: null,
          type: "worker_exhausted",
          detail: `role=${role} gave up after ${state.consecutiveCrashes} consecutive crashes`,
        });
        this.failRun("worker_exhausted", `role=${role} crashed ${state.consecutiveCrashes} times in a row`);
        return;
      }

      const base = this.options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
      const cap = this.options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
      const backoffMs = Math.min(base * 2 ** (state.consecutiveCrashes - 1), cap);
      this.options.events.write({
        agent: "supervisor",
        task: null,
        type: "worker_restarting",
        detail: `role=${role} attempt=${state.consecutiveCrashes} backoffMs=${backoffMs}`,
      });
      state.backoffTimer = this.setTimer(() => {
        state.backoffTimer = null;
        if (!this.stopping) this.spawnRole(role);
      }, backoffMs);
    });
  }

  /** Stops every worker gracefully (SIGTERM, then SIGKILL after a grace period), logs the reason, and marks the run stopped. */
  stop(reason: StopReason): void {
    if (this.stopping) return;
    this.stopping = true;
    this.stopReason = reason;
    if (this.pollTimer !== null) this.clearTimer(this.pollTimer);

    for (const role of Object.keys(this.roles) as WorkerRole[]) {
      const state = this.roles[role];
      if (state.backoffTimer !== null) {
        this.clearTimer(state.backoffTimer);
        state.backoffTimer = null;
      }
      if (state.process) {
        state.process.kill("SIGTERM");
        this.setTimer(() => {
          if (state.process) state.process.kill("SIGKILL");
        }, KILL_GRACE_MS);
      }
    }

    this.options.events.write({ agent: "supervisor", task: null, type: "run_stopped", detail: reason });
    markRunStopped(this.options.runsRoot, this.options.runId, reason);
    this.resolveStopped?.();
  }
}
