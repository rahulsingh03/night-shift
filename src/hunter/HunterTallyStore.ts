import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

// Same createRequire workaround as QueueStore.ts: a static import of node:sqlite is mis-resolved
// by Vite's builtin-module handling (used by the Vitest runner) to the bare "sqlite" package.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };

export interface TallyRow {
  readonly testId: string;
  readonly passed: number;
  readonly failed: number;
  /** A bounded sample of recent failure/error messages, for the Hunter agent's evidence. */
  readonly messages: readonly string[];
}

const MAX_SAMPLE_MESSAGES = 5;
const MAX_MESSAGE_CHARS = 1_000;

interface TallyTableRow {
  test_id: string;
  passed: number;
  failed: number;
  messages_json: string;
  updated_at: string;
}

/**
 * Durable, per-test running counts of pass/fail observations across Hunter rounds, separate from
 * QueueStore's `tasks` table (QueueStore owns confirmed task state; this owns the raw evidence a
 * test accumulates on its way to being confirmed). Kept in its own SQLite file so QueueStore stays
 * the only writer of the task database, as the brief requires, while a Hunter restart (crash or
 * --resume) still picks up exactly where its round counts left off instead of starting over.
 */
/**
 * Tests with at least one recorded failure, read by another process (the Fixer) without writing:
 * no table is created and no pragma changed. Empty when the Hunter has not written anything yet.
 */
export function readTestsWithFailures(dbPath: string): string[] {
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'test_tallies'").get();
    if (!table) return [];
    const rows = db.prepare("SELECT test_id FROM test_tallies WHERE failed > 0 ORDER BY test_id").all() as unknown as { test_id: string }[];
    return rows.map((row) => row.test_id);
  } finally {
    db.close();
  }
}

export class HunterTallyStore {
  private readonly db: DatabaseSyncType;
  private readonly clock: () => Date;

  constructor(dbPath: string, options: { clock?: () => Date } = {}) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.clock = options.clock ?? (() => new Date());
    // busy_timeout first: see QueueStore.ts's constructor for why order matters here.
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS test_tallies (
        test_id      TEXT PRIMARY KEY,
        passed       INTEGER NOT NULL DEFAULT 0,
        failed       INTEGER NOT NULL DEFAULT 0,
        messages_json TEXT NOT NULL DEFAULT '[]',
        updated_at   TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  private mapRow(row: TallyTableRow): TallyRow {
    return {
      testId: row.test_id,
      passed: row.passed,
      failed: row.failed,
      messages: JSON.parse(row.messages_json) as string[],
    };
  }

  get(testId: string): TallyRow | null {
    const row = this.db.prepare("SELECT * FROM test_tallies WHERE test_id = ?").get(testId) as
      | TallyTableRow
      | undefined;
    return row ? this.mapRow(row) : null;
  }

  listAll(): TallyRow[] {
    const rows = this.db.prepare("SELECT * FROM test_tallies ORDER BY test_id ASC").all() as unknown as TallyTableRow[];
    return rows.map((row) => this.mapRow(row));
  }

  /** How many observations this test has accumulated so far (passed + failed; skipped doesn't count). */
  roundsSeen(testId: string): number {
    const row = this.get(testId);
    return row ? row.passed + row.failed : 0;
  }

  /** Records one observation (never "skipped": the caller filters those out before calling). */
  record(testId: string, status: "passed" | "failed", message?: string): TallyRow {
    const existing = this.get(testId) ?? { testId, passed: 0, failed: 0, messages: [] };
    const passed = existing.passed + (status === "passed" ? 1 : 0);
    const failed = existing.failed + (status === "failed" ? 1 : 0);
    const messages =
      status === "failed" && message && existing.messages.length < MAX_SAMPLE_MESSAGES
        ? [...existing.messages, message.slice(0, MAX_MESSAGE_CHARS)]
        : existing.messages;

    this.db
      .prepare(
        `INSERT INTO test_tallies (test_id, passed, failed, messages_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(test_id) DO UPDATE SET passed = ?, failed = ?, messages_json = ?, updated_at = ?`
      )
      .run(
        testId,
        passed,
        failed,
        JSON.stringify(messages),
        this.clock().toISOString(),
        passed,
        failed,
        JSON.stringify(messages),
        this.clock().toISOString()
      );
    return { testId, passed, failed, messages };
  }

  /** Clears a test's tally, e.g. once it has been confirmed/ignored/marked broken and no longer needs tracking. */
  delete(testId: string): void {
    this.db.prepare("DELETE FROM test_tallies WHERE test_id = ?").run(testId);
  }
}
