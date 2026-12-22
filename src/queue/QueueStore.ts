import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { DatabaseSync as DatabaseSyncType, StatementSync } from "node:sqlite";
import { MEASURED_PREFIX, stripModelRates } from "../hunter/flakeMeasurement.js";

/** Placeholder notes line written at confirmation, replaced by the first hypothesis. */
export const AWAITING_HYPOTHESIS = "awaiting hypothesis";
/** Marks a model-written hypothesis line in a task's notes. */
export const HYPOTHESIS_PREFIX = "[hypothesis]";

/** recordHypothesis's outcome: recorded only while the task is confirmed_flaky or fixing. */
export interface HypothesisResult {
  readonly recorded: boolean;
  /** The task's state when the hypothesis arrived. */
  readonly state: TaskState;
  readonly task: TaskRecord;
}
import type { FlakeCategory, TaskRecord, TaskState } from "./types.js";

// Loaded through createRequire, not a static `import`, because Vite's builtin-module handling
// (used by the Vitest test runner) predates node:sqlite and mis-resolves it to the bare,
// nonexistent "sqlite" package when it is imported with a static ESM `import` statement. A plain
// CommonJS require() is invisible to that transform and always reaches Node's real built-in.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: typeof DatabaseSyncType;
};

/** Thrown for any invalid state transition, missing row, or lost ownership. */
export class QueueStoreError extends Error {}

/** The extra columns a state transition may set alongside state/updated_at/claim fields. */
type TaskFieldUpdates = Record<string, string | number | null>;

interface TaskRow {
  id: number;
  test_id: string;
  state: TaskState;
  claimed_by: string | null;
  lease_expires_at: string | null;
  attempts: number;
  flake_rate: number | null;
  category: FlakeCategory | null;
  notes: string | null;
  updated_at: string;
}

export interface QueueStoreOptions {
  /** Injectable clock, so lease-expiry tests do not need to sleep in real time. */
  readonly clock?: () => Date;
}

/**
 * The only module in Night Shift that writes the task database. Hunter and Fixer agents reach it
 * only through tools built on top of this class (see M2/M3); nothing else touches the SQLite file.
 *
 * Concurrency model: every mutation that depends on current state is a single UPDATE statement
 * whose WHERE clause re-checks that state, wrapped in a BEGIN IMMEDIATE transaction. SQLite's own
 * file locking makes that atomic across processes, so two workers (even in separate OS processes)
 * racing to claim the same row never both succeed.
 */
export class QueueStore {
  private readonly db: DatabaseSyncType;
  private readonly clock: () => Date;

  constructor(dbPath: string, options: QueueStoreOptions = {}) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.clock = options.clock ?? (() => new Date());
    // busy_timeout MUST be set first: it is itself what makes a concurrent process's lock wait
    // and retry instead of throwing "database is locked" at once, and the very next statement
    // (the WAL mode switch) is exactly the kind of brief exclusive lock two processes opening the
    // same file at nearly the same moment can collide on.
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        test_id          TEXT NOT NULL UNIQUE,
        state            TEXT NOT NULL,
        claimed_by       TEXT,
        lease_expires_at TEXT,
        attempts         INTEGER NOT NULL DEFAULT 0,
        flake_rate       REAL,
        category         TEXT,
        notes            TEXT,
        updated_at       TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);
    `);
    // Added after the first release: a resumed older run's database lacks it.
    const columns = this.get("PRAGMA table_info(tasks)").all() as unknown as { name: string }[];
    if (!columns.some((column) => column.name === "last_checked_at")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN last_checked_at TEXT");
    }
  }

  private nowIso(): string {
    return this.clock().toISOString();
  }

  private mapRow(row: TaskRow): TaskRecord {
    return {
      id: row.id,
      testId: row.test_id,
      state: row.state,
      claimedBy: row.claimed_by,
      leaseExpiresAt: row.lease_expires_at,
      attempts: row.attempts,
      flakeRate: row.flake_rate,
      category: row.category,
      notes: row.notes,
      updatedAt: row.updated_at,
    };
  }

  private get(sql: string): StatementSync {
    return this.db.prepare(sql);
  }

  /** Runs fn inside a BEGIN IMMEDIATE transaction, rolling back if it throws. */
  private inTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getById(id: number): TaskRecord | null {
    const row = this.get("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  getByTestId(testId: string): TaskRecord | null {
    const row = this.get("SELECT * FROM tasks WHERE test_id = ?").get(testId) as TaskRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  listByState(state: TaskState): TaskRecord[] {
    const rows = this.get("SELECT * FROM tasks WHERE state = ? ORDER BY updated_at ASC").all(
      state
    ) as unknown as TaskRow[];
    return rows.map((row) => this.mapRow(row));
  }

  listAll(): TaskRecord[] {
    const rows = this.get("SELECT * FROM tasks ORDER BY id ASC").all() as unknown as TaskRow[];
    return rows.map((row) => this.mapRow(row));
  }

  /**
   * Registers a test as a candidate to watch. Idempotent: calling it again for the same test_id
   * returns the existing row unchanged, whatever state it has since moved to.
   */
  registerCandidate(testId: string): TaskRecord {
    return this.inTransaction(() => {
      const existing = this.getByTestId(testId);
      if (existing) return existing;
      const now = this.nowIso();
      const result = this.get(
        `INSERT INTO tasks (test_id, state, attempts, updated_at) VALUES (?, 'candidate', 0, ?)`
      ).run(testId, now);
      return this.mustGetById(Number(result.lastInsertRowid));
    });
  }

  /** candidate -> confirmed_flaky, recording the Hunter's measured rate and hypothesis. */
  confirmFlaky(
    testId: string,
    details: { flakeRate: number; category: FlakeCategory; notes: string }
  ): TaskRecord {
    return this.transitionByTestId(testId, "candidate", "confirmed_flaky", {
      flake_rate: details.flakeRate,
      category: details.category,
      notes: details.notes,
    });
  }

  /**
   * candidate -> unstable_environment: suspected flaky from accumulated rounds, but after a reset of
   * the role's state it no longer both passed and failed. Report only, never fixed.
   */
  markUnstableEnvironment(testId: string, notes: string): TaskRecord {
    return this.transitionByTestId(testId, "candidate", "unstable_environment", { notes });
  }

  /** candidate -> broken. Report only: Night Shift never attempts to fix an always-failing test. */
  markBroken(testId: string, notes: string): TaskRecord {
    return this.transitionByTestId(testId, "candidate", "broken", { notes });
  }

  /**
   * Appends the Hunter's hypothesis to a confirmed test's notes. This is what the Hunter agent's LLM
   * step writes through its queue_recordHypothesis tool, once plain code has already confirmed the
   * test flaky. The hypothesis is optional context: the Fixer may claim the task first (a race,
   * not a bug), so this never throws because the task moved on.
   *
   * - confirmed_flaky: appends the note and sets the category.
   * - fixing: appends the note only; the state, the claim and the lease are untouched (the category
   *   is filled in only while it is still unknown).
   * - any other state: nothing is written; the caller logs `hypothesis_skipped` with the state.
   *
   * Append-only: earlier notes (the code-written `[measured]` line first, the only source of a
   * flake rate) are kept; the `awaiting hypothesis` placeholder is dropped; incoming lines already
   * present (a model echoing the task notes) or claiming to be measured are not repeated; any rate
   * or percentage in the model's text is stripped. Throws only for an unknown test_id.
   */
  recordHypothesis(testId: string, details: { category: FlakeCategory; notes: string }): HypothesisResult {
    return this.inTransaction(() => {
      const row = this.getByTestId(testId);
      if (!row) throw new QueueStoreError(`Unknown test_id: ${testId}`);
      if (row.state !== "confirmed_flaky" && row.state !== "fixing") {
        return { recorded: false, state: row.state, task: row };
      }
      const isMeasured = (line: string): boolean => line.trimStart().startsWith(MEASURED_PREFIX);
      const existing = (row.notes ?? "").split("\n").filter((line) => line.trim() !== AWAITING_HYPOTHESIS && line.trim() !== "");
      const seen = new Set(existing.map((line) => line.trim()));
      const hypothesis = stripModelRates(
        details.notes
          .split("\n")
          .filter((line) => !isMeasured(line) && line.trim() !== AWAITING_HYPOTHESIS && !seen.has(line.trim()))
          .join("\n")
          .trim()
      );
      const notes = [...existing, ...(hypothesis ? [`${HYPOTHESIS_PREFIX} ${hypothesis}`] : [])].join("\n");
      const setCategory =
        row.category !== "order_dependent" && (row.state === "confirmed_flaky" || row.category === null || row.category === "unknown");
      this.applyUpdate(row.id, row.state, setCategory ? { category: details.category, notes } : { notes });
      return { recorded: true, state: row.state, task: this.mustGetById(row.id) };
    });
  }

  /**
   * Atomically claims one task that is ready to be fixed: a fresh confirmed_flaky task, or a
   * fixing task whose lease expired (its previous worker is presumed dead). Returns null when
   * nothing is claimable right now, rather than throwing, since that is the expected idle case.
   */
  claimForFixing(workerId: string, leaseMs: number): TaskRecord | null {
    return this.inTransaction(() => {
      const now = this.nowIso();
      const candidate = this.get(
        `SELECT * FROM tasks
         WHERE state IN ('confirmed_flaky', 'fixing')
           AND (claimed_by IS NULL OR lease_expires_at < ?)
         ORDER BY updated_at ASC LIMIT 1`
      ).get(now) as TaskRow | undefined;
      if (!candidate) return null;

      const leaseExpiresAt = new Date(this.clock().getTime() + leaseMs).toISOString();
      const result = this.get(
        `UPDATE tasks
         SET state = 'fixing', claimed_by = ?, lease_expires_at = ?, attempts = attempts + 1, updated_at = ?
         WHERE id = ?
           AND state IN ('confirmed_flaky', 'fixing')
           AND (claimed_by IS NULL OR lease_expires_at < ?)`
      ).run(workerId, leaseExpiresAt, now, candidate.id, now);
      if (result.changes !== 1) return null; // another worker won the race between select and update
      return this.mustGetById(candidate.id);
    });
  }

  /** Heartbeat: extends the lease of a task this worker currently holds. */
  renewLease(id: number, workerId: string, leaseMs: number): TaskRecord {
    return this.inTransaction(() => {
      const now = this.clock();
      const leaseExpiresAt = new Date(now.getTime() + leaseMs).toISOString();
      const result = this.get(
        `UPDATE tasks SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND claimed_by = ?`
      ).run(leaseExpiresAt, now.toISOString(), id, workerId);
      if (result.changes !== 1) {
        throw new QueueStoreError(`Cannot renew lease: task ${id} is not held by ${workerId}.`);
      }
      return this.mustGetById(id);
    });
  }

  /** fixing -> fixed. Must be called by the worker that currently holds the task. */
  markFixed(id: number, workerId: string): TaskRecord {
    return this.transitionById(id, "fixing", "fixed", workerId, {});
  }

  /** fixing -> needs_human, after exhausting attempts. Must be called by the current holder. */
  markNeedsHuman(id: number, workerId: string, notes: string): TaskRecord {
    return this.transitionById(id, "fixing", "needs_human", workerId, { notes });
  }

  /** fixing -> confirmed_flaky: a failed attempt that still has retries left. Clears the lease. */
  returnToQueue(id: number, workerId: string, notes: string): TaskRecord {
    return this.transitionById(id, "fixing", "confirmed_flaky", workerId, { notes });
  }

  /** fixing -> confirmed_flaky without using up the attempt (an outage stopped it). Clears the lease, keeps the notes. */
  returnToQueueKeepingAttempt(id: number, workerId: string): TaskRecord {
    const attempts = Math.max(0, (this.getById(id)?.attempts ?? 1) - 1);
    return this.transitionById(id, "fixing", "confirmed_flaky", workerId, { attempts });
  }

  /** Gives back every task this worker holds, attempts included: it is about to exit in the middle of one. */
  releaseHeldBy(workerId: string): void {
    for (const task of this.listByState("fixing")) {
      if (task.claimedBy === workerId) this.returnToQueueKeepingAttempt(task.id, workerId);
    }
  }

  /** Tests whose own failures say nothing about another test's fix: confirmed_flaky, order_dependent or needs_human. */
  listKnownFlaky(): string[] {
    const rows = this.get(
      `SELECT test_id FROM tasks WHERE state IN ('confirmed_flaky', 'needs_human') OR category = 'order_dependent' ORDER BY test_id`
    ).all() as unknown as { test_id: string }[];
    return rows.map((row) => row.test_id);
  }

  /** The fixed task longest without a check, if it was fixed (or last checked) at least intervalMs ago. */
  nextFixedDueForCheck(intervalMs: number): TaskRecord | null {
    const dueBefore = new Date(this.clock().getTime() - intervalMs).toISOString();
    const row = this.get(
      `SELECT * FROM tasks
       WHERE state = 'fixed' AND COALESCE(last_checked_at, updated_at) <= ?
       ORDER BY COALESCE(last_checked_at, updated_at) ASC LIMIT 1`
    ).get(dueBefore) as TaskRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  /** Records that a fixed task was just checked. Leaves updated_at alone: the state did not change. */
  recordFixedCheck(id: number): void {
    this.get("UPDATE tasks SET last_checked_at = ? WHERE id = ? AND state = 'fixed'").run(this.nowIso(), id);
  }

  /** fixed -> needs_human: a later check found the fix no longer holds. The reason is appended to the notes. */
  markRegressed(testId: string, reason: string): TaskRecord {
    const earlier = this.getByTestId(testId)?.notes;
    return this.transitionByTestId(testId, "fixed", "needs_human", { notes: [earlier, `[regression] ${reason}`].filter(Boolean).join("\n") });
  }

  /**
   * Clears every lease that expired at or before now, leaving each task's state untouched so it
   * becomes claimable again. Returns the tasks that were reclaimed, for the caller to log.
   */
  reclaimExpiredLeases(): TaskRecord[] {
    return this.inTransaction(() => {
      const now = this.nowIso();
      const stale = this.get(
        `SELECT * FROM tasks WHERE claimed_by IS NOT NULL AND lease_expires_at < ?`
      ).all(now) as unknown as TaskRow[];
      for (const row of stale) {
        this.get(
          `UPDATE tasks SET claimed_by = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?`
        ).run(now, row.id);
      }
      return stale.map((row) => this.mustGetById(row.id));
    });
  }

  private mustGetById(id: number): TaskRecord {
    const record = this.getById(id);
    if (!record) throw new QueueStoreError(`Task ${id} vanished inside a transaction.`);
    return record;
  }

  /** Shared machinery for a state change looked up by test_id, with no ownership check. */
  private transitionByTestId(
    testId: string,
    from: TaskState,
    to: TaskState,
    fields: TaskFieldUpdates
  ): TaskRecord {
    return this.inTransaction(() => {
      const row = this.getByTestId(testId);
      if (!row) throw new QueueStoreError(`Unknown test_id: ${testId}`);
      if (row.state !== from) {
        throw new QueueStoreError(
          `Cannot move ${testId} from ${row.state} to ${to}: it is not in state ${from}.`
        );
      }
      this.applyUpdate(row.id, to, fields);
      return this.mustGetById(row.id);
    });
  }

  /** Shared machinery for a state change looked up by id, requiring ownership by workerId. */
  private transitionById(
    id: number,
    from: TaskState,
    to: TaskState,
    workerId: string,
    fields: TaskFieldUpdates
  ): TaskRecord {
    return this.inTransaction(() => {
      const row = this.getById(id);
      if (!row) throw new QueueStoreError(`Unknown task id: ${id}`);
      if (row.state !== from) {
        throw new QueueStoreError(`Cannot move task ${id} from ${row.state} to ${to}: not in state ${from}.`);
      }
      if (row.claimedBy !== workerId) {
        throw new QueueStoreError(`Cannot move task ${id} to ${to}: held by ${row.claimedBy ?? "nobody"}, not ${workerId}.`);
      }
      this.applyUpdate(id, to, { ...fields, claimed_by: null, lease_expires_at: null });
      return this.mustGetById(id);
    });
  }

  private applyUpdate(id: number, state: TaskState, fields: TaskFieldUpdates): void {
    const columns = Object.keys(fields);
    const setClause = ["state = ?", "updated_at = ?", ...columns.map((column) => `${column} = ?`)].join(
      ", "
    );
    const values = [state, this.nowIso(), ...columns.map((column) => fields[column] ?? null)];
    this.get(`UPDATE tasks SET ${setClause} WHERE id = ?`).run(...values, id);
  }
}
