import type { EventLog } from "../events/EventLog.js";
import { redactSecrets } from "../testrunner/spawnWithTimeout.js";
import { isPastDeadline, markRunStopped, recordActiveTime, type RunRecord } from "./RunStore.js";
import type { SpendLedger } from "./spendLedger.js";
import { join } from "node:path";
import { readEventLines } from "../events/readEvents.js";
import { MODEL_KEY_REJECTED_EXIT_CODE, parseHaltDetail, WORKER_HALTED_EXIT_CODE } from "./workerHalt.js";

export type WorkerRole = "hunter" | "fixer";

/** The minimal shape of a child process the Supervisor needs; node:child_process's ChildProcess satisfies it. */
export interface SupervisedProcess {
  readonly pid?: number | undefined;
  /** The worker's stderr, when piped: its tail gives a crash's last error message. */
  readonly stderr?: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

/** Keeps this much of each worker's stderr (the tail), enough for the last error and its stack. */
const STDERR_TAIL_CHARS = 8_000;
/** worker_crashed carries at most this much of the last error message. */
export const CRASH_MESSAGE_MAX_CHARS = 500;
const ERROR_LINE = /error|fatal|exception|uncaught|unhandled/i;
const SECRET_ASSIGNMENT = /\b(password|passwd|pwd|secret|token|api[_-]?key)(\s{0,3}[=:]\s{0,3})[^\s,;"']{1,200}/gi;

/**
 * The last error message in a worker's stderr tail: from the last line that looks like an error
 * ("hunterWorker: fatal: Error: ...") to the end, else the last non-empty line. Secrets are
 * redacted (env values whose key looks secret, and `password=...`-style assignments) before the
 * first CRASH_MESSAGE_MAX_CHARS characters are kept.
 */
export function lastErrorMessage(stderrTail: string, env: Readonly<Record<string, string | undefined>>): string {
  const lines = stderrTail.split("\n").map((line) => line.trimEnd()).filter((line) => line.length > 0);
  if (lines.length === 0) return "no stderr captured";
  let start = lines.length - 1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (ERROR_LINE.test(lines[i]!)) {
      start = i;
      break;
    }
  }
  const definedEnv = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const redacted = redactSecrets(lines.slice(start).join("\n"), definedEnv).replace(SECRET_ASSIGNMENT, "$1$2[redacted]");
  return redacted.slice(0, CRASH_MESSAGE_MAX_CHARS);
}

export interface SupervisorOptions {
  readonly runsRoot: string;
  readonly runId: string;
  readonly spendLedger: SpendLedger;
  readonly events: EventLog;
  /** Starts (or restarts) one role's worker process. Called once per role at start(), and again on an unexpected exit. */
  readonly spawn: (role: WorkerRole) => SupervisedProcess;
  /** Checked on every deadline/budget poll; returns the current run record (so a resumed run's own deadline applies). */
  readonly loadRunRecord: () => RunRecord;
  /** How often to poll the deadline/budget/backoff state, in ms. */
  readonly pollIntervalMs?: number;
  /** Base backoff before the first restart; doubles each consecutive crash, capped at maxBackoffMs. */
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  /** A role that crashes more than this many times within crashWindowMs fails the run (default 5). */
  readonly maxCrashesInWindow?: number;
  /** The sliding window for maxCrashesInWindow (default 10 minutes). */
  readonly crashWindowMs?: number;
  /** Env whose secret-looking values are redacted from crash messages (default process.env). */
  readonly redactEnv?: Readonly<Record<string, string | undefined>>;
  readonly clock?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_MAX_CRASHES_IN_WINDOW = 5;
const DEFAULT_CRASH_WINDOW_MS = 10 * 60 * 1000;
/** Grace period between SIGTERM and SIGKILL when stopping a worker that does not exit on its own. */
const KILL_GRACE_MS = 5_000;

export type StopReason = "deadline_reached" | "budget_exhausted" | "worker_exhausted" | "worker_halted" | "model_key_rejected" | "signal" | "manual";

/** Stop reasons that mean the run failed (a role is gone for good), not that it finished: exit non-zero. */
export const FAILED_STOP_REASONS: readonly StopReason[] = ["worker_halted", "worker_exhausted", "model_key_rejected"];

export function isFailedStopReason(reason: StopReason | null): boolean {
  return reason !== null && FAILED_STOP_REASONS.includes(reason);
}

interface RoleState {
  process: SupervisedProcess | null;
  /** Drives the backoff; reset by a clean exit. */
  consecutiveCrashes: number;
  /** Clock times of recent crashes, pruned to the crash window. */
  crashTimes: number[];
  restarts: number;
  backoffTimer: unknown;
}

function newRoleState(): RoleState {
  return { process: null, consecutiveCrashes: 0, crashTimes: [], restarts: 0, backoffTimer: null };
}

/**
 * Runs Hunter and Fixer as separate OS processes with distinct worker ids, restarts a crashed
 * worker with exponential backoff, and stops the whole run — gracefully, with a logged reason —
 * once the run's active-time deadline passes or its spend ledger reaches the budget cap. Nothing here
 * ever pads idle time: the poll interval only checks stop conditions, and a role's own worker loop
 * decides what work (if any) to do between polls.
 */
export class Supervisor {
  private readonly roles: Record<WorkerRole, RoleState> = {
    hunter: newRoleState(),
    fixer: newRoleState(),
  };
  private stopping = false;
  private pollTimer: unknown = null;
  private stopReason: StopReason | null = null;
  private failureDetail: string | null = null;
  private lastError: string | null = null;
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

  /** The error text behind the failure (redacted), or null if the run did not fail or left none. */
  getLastError(): string | null {
    return this.lastError;
  }

  /** Why a role halted itself, from its own worker_halted event (written before it exits, so never missed). */
  private readHalt(role: WorkerRole, exitCode: number): { readonly reason: string; readonly lastError: string | null } {
    const events = readEventLines(join(this.options.runsRoot, this.options.runId, "events.jsonl"));
    const halted = events.findLast((event) => event.type === "worker_halted" && event.agent === role);
    return halted ? parseHaltDetail(halted.detail) : { reason: `halted permanently (exit ${exitCode})`, lastError: null };
  }

  /** Logs run_failed with the reason, then stops every remaining worker. */
  private failRun(reason: StopReason, detail: string, lastError: string | null): void {
    if (this.stopping) return;
    this.failureDetail = detail;
    this.lastError = lastError;
    this.options.events.write({ agent: "supervisor", task: null, type: "run_failed", detail: `reason=${reason} ${detail}` });
    this.stop(reason);
  }

  /** Persists active time, then checks deadline and budget, without waiting for the next poll tick. Exposed for tests. */
  checkNow(): void {
    if (this.stopping) return;
    recordActiveTime(this.options.runsRoot, this.options.runId, new Date(this.clock()));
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

    let stderrTail = "";
    proc.stderr?.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_CHARS);
    });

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
      const halt = code === WORKER_HALTED_EXIT_CODE || code === MODEL_KEY_REJECTED_EXIT_CODE ? this.readHalt(role, code) : null;
      const stderrMessage = lastErrorMessage(stderrTail, this.options.redactEnv ?? process.env);
      if (!clean) {
        // A halted worker's stderr holds only unrelated output (git's "HEAD is now at ...").
        const message = halt ? `${halt.reason}; see the worker_halted event` : stderrMessage;
        this.options.events.write({
          agent: "supervisor",
          task: null,
          type: "worker_crashed",
          detail: `role=${role} exitCode=${code ?? "null"} signal=${signal ?? "null"} lastError=${message}`,
        });
      }

      if (halt) {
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
        const reason = code === MODEL_KEY_REJECTED_EXIT_CODE ? "model_key_rejected" : "worker_halted";
        this.failRun(reason, `role=${role} ${halt.reason}`, halt.lastError);
        return;
      }

      if (clean) {
        state.consecutiveCrashes = 0;
        this.spawnRole(role); // a worker loop that returned on its own still has more work to do
        return;
      }

      state.consecutiveCrashes += 1;
      const now = this.clock();
      const windowMs = this.options.crashWindowMs ?? DEFAULT_CRASH_WINDOW_MS;
      state.crashTimes = [...state.crashTimes.filter((at) => at > now - windowMs), now];
      const maxCrashes = this.options.maxCrashesInWindow ?? DEFAULT_MAX_CRASHES_IN_WINDOW;
      if (state.crashTimes.length > maxCrashes) {
        const windowMin = Math.round(windowMs / 60_000);
        this.options.events.write({
          agent: "supervisor",
          task: null,
          type: "worker_exhausted",
          detail: `role=${role} crashed ${state.crashTimes.length} times in ${windowMin} min (max ${maxCrashes}); not restarted`,
        });
        this.failRun("worker_exhausted", `role=${role} crashed ${state.crashTimes.length} times in ${windowMin} min (max ${maxCrashes})`, stderrMessage);
        return;
      }

      const base = this.options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
      const cap = this.options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
      const backoffMs = Math.min(base * 2 ** (state.consecutiveCrashes - 1), cap);
      state.backoffTimer = this.setTimer(() => {
        state.backoffTimer = null;
        if (this.stopping) return;
        state.restarts += 1;
        this.options.events.write({
          agent: "supervisor",
          task: null,
          type: "worker_restarted",
          detail: `role=${role} restartCount=${state.restarts} backoffMs=${backoffMs}`,
        });
        this.spawnRole(role);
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
    markRunStopped(this.options.runsRoot, this.options.runId, reason, new Date(this.clock()));
    this.resolveStopped?.();
  }
}
