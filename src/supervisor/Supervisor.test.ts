import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../events/EventLog.js";
import { createRun, loadRun } from "./RunStore.js";
import { SpendLedger } from "./spendLedger.js";
import { isFailedStopReason, Supervisor, type SupervisedProcess, type WorkerRole } from "./Supervisor.js";
import { WORKER_HALTED_EXIT_CODE } from "./workerHalt.js";

let nextFakePid = 1;

/** A fake child process: an EventEmitter with the pid/kill shape Supervisor needs, plus test hooks. */
class FakeProcess extends EventEmitter implements SupervisedProcess {
  pid = nextFakePid++;
  killedWith: NodeJS.Signals[] = [];
  readonly stderr = new EventEmitter();
  kill(signal?: NodeJS.Signals): boolean {
    this.killedWith.push(signal ?? "SIGTERM");
    return true;
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit("exit", code, signal);
  }
}

/** A controllable fake clock + timer queue, so backoff/poll logic is deterministic and instant. */
class FakeScheduler {
  now = 0;
  private nextHandle = 1;
  private readonly timers = new Map<number, { dueAt: number; fn: () => void }>();

  clock = (): number => this.now;
  setTimer = (fn: () => void, ms: number): number => {
    const handle = this.nextHandle++;
    this.timers.set(handle, { dueAt: this.now + ms, fn });
    return handle;
  };
  clearTimer = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };

  /** Advances the fake clock and runs every timer whose due time has passed, in due-time order. */
  advance(ms: number): void {
    this.now += ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, t]) => t.dueAt <= this.now).sort((a, b) => a[1].dueAt - b[1].dueAt);
      const next = due[0];
      if (!next) break;
      const [handle, timer] = next;
      this.timers.delete(handle);
      timer.fn();
    }
  }
}

describe("Supervisor", () => {
  let dir: string;
  let runsRoot: string;
  let events: EventLog;
  let ledger: SpendLedger;
  let scheduler: FakeScheduler;
  let processes: Record<WorkerRole, FakeProcess[]>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-supervisor-"));
    runsRoot = join(dir, "runs");
    events = new EventLog(join(runsRoot, "run-1", "events.jsonl"), "supervisor");
    ledger = new SpendLedger(join(runsRoot, "run-1", "spend.jsonl"));
    scheduler = new FakeScheduler();
    processes = { hunter: [], fixer: [] };
    createRun(runsRoot, {
      runId: "run-1",
      runHours: 6,
      maxUsd: 1,
      baseCommit: "abc",
      targetRepoPath: "/x",
      fakeModel: true,
      now: new Date(0),
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function spawn(role: WorkerRole): FakeProcess {
    const proc = new FakeProcess();
    processes[role].push(proc);
    return proc;
  }

  function makeSupervisor(overrides: Partial<ConstructorParameters<typeof Supervisor>[0]> = {}): Supervisor {
    return new Supervisor({
      runsRoot,
      runId: "run-1",
      spendLedger: ledger,
      events,
      spawn,
      loadRunRecord: () => loadRun(runsRoot, "run-1"),
      clock: scheduler.clock,
      setTimer: scheduler.setTimer,
      clearTimer: scheduler.clearTimer,
      ...overrides,
    });
  }

  it("spawns one process per role on start()", () => {
    const supervisor = makeSupervisor();
    supervisor.start();
    expect(processes.hunter).toHaveLength(1);
    expect(processes.fixer).toHaveLength(1);
  });

  it("restarts a worker that exits non-zero, with exponential backoff", async () => {
    const supervisor = makeSupervisor({ baseBackoffMs: 1_000, maxBackoffMs: 30_000 });
    supervisor.start();

    processes.hunter[0]!.exit(1); // crash
    expect(processes.hunter).toHaveLength(1); // not yet: backoff hasn't elapsed

    scheduler.advance(999);
    expect(processes.hunter).toHaveLength(1);
    scheduler.advance(1); // 1000ms total: first backoff fires
    expect(processes.hunter).toHaveLength(2);

    processes.hunter[1]!.exit(1); // second consecutive crash: backoff doubles to 2000ms
    scheduler.advance(1999);
    expect(processes.hunter).toHaveLength(2);
    scheduler.advance(1);
    expect(processes.hunter).toHaveLength(3);
  });

  it("restarts a worker that exits cleanly (code 0) immediately, with no backoff and no crash count", async () => {
    const supervisor = makeSupervisor();
    supervisor.start();
    processes.hunter[0]!.exit(0);
    expect(processes.hunter).toHaveLength(2); // restarted at once
  });

  function loggedEvents(): { type: string; detail: string }[] {
    return readFileSync(join(runsRoot, "run-1", "events.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { type: string; detail: string });
  }

  it("crash -> worker_crashed with role, exit code and the redacted last error -> worker_restarted after the backoff", () => {
    const supervisor = makeSupervisor({
      baseBackoffMs: 1_000,
      maxBackoffMs: 30_000,
      // eslint-disable-next-line sonarjs/no-hardcoded-passwords -- fake secret: the test checks it is redacted
      redactEnv: { DB_PASSWORD: "hunter2-secret", PATH: "/usr/bin" },
    });
    supervisor.start();

    const hunter = processes.hunter[0]!;
    hunter.stderr.emit("data", Buffer.from("cycle 3 started\n"));
    hunter.stderr.emit(
      "data",
      "hunterWorker: fatal: QueueStoreError: Cannot record a hypothesis: it is fixing (dsn mysql://u:hunter2-secret@db, api_key=sk-live-123)\n    at recordHypothesis (QueueStore.ts:202)\n"
    );
    hunter.exit(1);

    const crashed = loggedEvents().find((e) => e.type === "worker_crashed");
    expect(crashed?.detail).toContain("role=hunter exitCode=1");
    expect(crashed?.detail).toContain("lastError=hunterWorker: fatal: QueueStoreError: Cannot record a hypothesis");
    expect(crashed?.detail).toContain("at recordHypothesis");
    expect(crashed?.detail).not.toContain("cycle 3 started");
    expect(crashed?.detail).not.toContain("hunter2-secret");
    expect(crashed?.detail).not.toContain("sk-live-123");
    expect(loggedEvents().some((e) => e.type === "worker_restarted")).toBe(false); // backoff not elapsed yet

    scheduler.advance(1_000);
    expect(processes.hunter).toHaveLength(2);
    const restarted = loggedEvents().find((e) => e.type === "worker_restarted");
    expect(restarted?.detail).toBe("role=hunter restartCount=1 backoffMs=1000");

    // the human log gets the same lines
    const humanLog = readFileSync(join(runsRoot, "night-shift.log"), "utf8");
    expect(humanLog).toMatch(/run=run-1 worker_crashed role=hunter exitCode=1 .*QueueStoreError/);
    expect(humanLog).toMatch(/run=run-1 worker_restarted role=hunter restartCount=1 backoffMs=1000/);
    expect(humanLog).not.toContain("hunter2-secret");

    processes.hunter[1]!.exit(1); // second crash: backoff doubles, restart count goes up
    scheduler.advance(2_000);
    expect(loggedEvents().filter((e) => e.type === "worker_restarted").at(-1)?.detail).toBe("role=hunter restartCount=2 backoffMs=2000");
    expect(supervisor.getStopReason()).toBeNull();
  });

  it("restart cap: more than 5 crashes within 10 minutes logs run_failed and stops the run, no further restart", async () => {
    const supervisor = makeSupervisor({ baseBackoffMs: 10, maxBackoffMs: 10 });
    supervisor.start();

    for (let crash = 0; crash < 5; crash += 1) {
      processes.fixer.at(-1)!.exit(1);
      scheduler.advance(10);
    }
    expect(supervisor.getStopReason()).toBeNull(); // 5 crashes: still within the cap
    expect(processes.fixer).toHaveLength(6);

    processes.fixer.at(-1)!.exit(1); // the 6th within 10 minutes
    scheduler.advance(10_000);

    expect(processes.fixer).toHaveLength(6); // not restarted
    expect(supervisor.getStopReason()).toBe("worker_exhausted");
    expect(processes.hunter[0]!.killedWith).toContain("SIGTERM");
    const events = loggedEvents();
    expect(events.filter((e) => e.type === "worker_crashed")).toHaveLength(6);
    expect(events.filter((e) => e.type === "worker_restarted")).toHaveLength(5);
    expect(events.find((e) => e.type === "run_failed")?.detail).toContain("reason=worker_exhausted role=fixer crashed 6 times in 10 min (max 5)");
    expect(readFileSync(join(runsRoot, "night-shift.log"), "utf8")).toContain("run_failed reason=worker_exhausted");
    await supervisor.waitUntilStopped();
    expect(loadRun(runsRoot, "run-1").stopReason).toBe("worker_exhausted");
  });

  it("restart cap is a sliding window: 6 crashes spread over more than 10 minutes keep restarting", () => {
    const supervisor = makeSupervisor({ baseBackoffMs: 10, maxBackoffMs: 10 });
    supervisor.start();

    for (let crash = 0; crash < 8; crash += 1) {
      processes.hunter.at(-1)!.exit(1);
      scheduler.advance(3 * 60 * 1000); // one crash every 3 minutes: at most 4 in any 10-minute window
    }

    expect(supervisor.getStopReason()).toBeNull();
    expect(processes.hunter).toHaveLength(9);
    expect(loggedEvents().some((e) => e.type === "run_failed")).toBe(false);
  });

  it("gives up on a role after maxCrashesInWindow and stops the whole run", async () => {
    const supervisor = makeSupervisor({ baseBackoffMs: 10, maxBackoffMs: 10, maxCrashesInWindow: 2 });
    supervisor.start();

    processes.hunter[0]!.exit(1);
    scheduler.advance(10);
    processes.hunter[1]!.exit(1);
    scheduler.advance(10);
    processes.hunter[2]!.exit(1); // third crash, over the max of 2

    expect(supervisor.getStopReason()).toBe("worker_exhausted");
    await supervisor.waitUntilStopped();
    expect(loadRun(runsRoot, "run-1").status).toBe("stopped");
    expect(loadRun(runsRoot, "run-1").stopReason).toBe("worker_exhausted");
  });

  it("stops gracefully (SIGTERM both workers) once the run's deadline passes", async () => {
    const supervisor = makeSupervisor({ pollIntervalMs: 1_000 });
    supervisor.start();

    scheduler.advance(6 * 60 * 60 * 1000 + 1_000); // past the 6-hour deadline, plus one poll tick

    expect(supervisor.getStopReason()).toBe("deadline_reached");
    expect(processes.hunter[0]!.killedWith).toContain("SIGTERM");
    expect(processes.fixer[0]!.killedWith).toContain("SIGTERM");
    await supervisor.waitUntilStopped();
    expect(loadRun(runsRoot, "run-1").stopReason).toBe("deadline_reached");
  });

  it("stops once the spend ledger reaches maxUsd, even before the deadline", async () => {
    const supervisor = makeSupervisor({ pollIntervalMs: 1_000 });
    supervisor.start();

    ledger.recordRunOutput("hunter", "openai:gpt-4o-mini", { inputTokens: 50_000_000, outputTokens: 50_000_000 }); // definitely over $1
    scheduler.advance(1_000);

    expect(supervisor.getStopReason()).toBe("budget_exhausted");
  });

  it("a role that halts deliberately (WORKER_HALTED_EXIT_CODE) is never restarted and fails the whole run", async () => {
    const supervisor = makeSupervisor({ baseBackoffMs: 10, maxBackoffMs: 10 });
    supervisor.start();

    processes.hunter[0]!.exit(WORKER_HALTED_EXIT_CODE);
    scheduler.advance(10_000); // plenty of time for any backoff timer to have fired, if one had been scheduled

    expect(processes.hunter).toHaveLength(1); // never restarted
    expect(supervisor.getStopReason()).toBe("worker_halted");
    expect(isFailedStopReason(supervisor.getStopReason())).toBe(true);
    expect(supervisor.getFailureDetail()).toContain("role=hunter");
    // the other role is stopped too, not left idling
    expect(processes.fixer).toHaveLength(1);
    expect(processes.fixer[0]!.killedWith).toContain("SIGTERM");
    await supervisor.waitUntilStopped();
    expect(loadRun(runsRoot, "run-1").stopReason).toBe("worker_halted");

    const logged = readFileSync(join(runsRoot, "run-1", "events.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { type: string; detail: string });
    const failed = logged.find((e) => e.type === "run_failed");
    expect(failed?.detail).toContain("reason=worker_halted");
    expect(logged.findIndex((e) => e.type === "run_failed")).toBeLessThan(logged.findIndex((e) => e.type === "run_stopped"));
  });

  it("deadline and budget stops are not failures; worker_exhausted is", () => {
    expect(isFailedStopReason("deadline_reached")).toBe(false);
    expect(isFailedStopReason("budget_exhausted")).toBe(false);
    expect(isFailedStopReason("signal")).toBe(false);
    expect(isFailedStopReason(null)).toBe(false);
    expect(isFailedStopReason("worker_exhausted")).toBe(true);
  });

  it("does not restart a worker that exits after stop() was called", async () => {
    const supervisor = makeSupervisor();
    supervisor.start();
    supervisor.stop("manual");
    processes.hunter[0]!.exit(1); // exits (simulating SIGTERM took effect) after stop
    expect(processes.hunter).toHaveLength(1); // no restart
  });

  it("stop() is idempotent: calling it twice does not double-kill or double-write the run record", () => {
    const supervisor = makeSupervisor();
    supervisor.start();
    supervisor.stop("manual");
    supervisor.stop("manual");
    expect(processes.hunter[0]!.killedWith).toHaveLength(1);
  });

  it("escalates to SIGKILL if a worker has not exited within the grace period after SIGTERM", () => {
    const supervisor = makeSupervisor();
    supervisor.start();
    supervisor.stop("manual");
    expect(processes.hunter[0]!.killedWith).toEqual(["SIGTERM"]);
    scheduler.advance(5_000);
    expect(processes.hunter[0]!.killedWith).toEqual(["SIGTERM", "SIGKILL"]);
  });
});
