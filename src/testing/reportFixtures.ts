import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertUnderWorkRoot } from "../workspace/workRoot.js";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };

/** Builders for morning-report fixtures: run folders and a small target git repo, all in temp dirs. */

export const FIXTURE_START = "2026-12-22T16:00:00.000Z";

export interface FixtureEvent {
  readonly timestamp: string;
  readonly agent: string;
  readonly task: string | null;
  readonly type: string;
  readonly detail: string;
}

/** An event `minutes` after FIXTURE_START. */
export function ev(minutes: number, type: string, detail = "", task: string | null = null, agent = task ? "fixer" : "supervisor"): FixtureEvent {
  return { timestamp: new Date(Date.parse(FIXTURE_START) + minutes * 60_000).toISOString(), agent, task, type, detail };
}

export interface QueueFixtureRow {
  readonly testId: string;
  readonly state: string;
  readonly attempts?: number;
  readonly flakeRate?: number | null;
  readonly category?: string | null;
}

export interface RunFixture {
  readonly runId: string;
  readonly run?: Record<string, unknown> | null;
  readonly events?: readonly FixtureEvent[];
  readonly rawEventLines?: readonly string[];
  readonly queue?: readonly QueueFixtureRow[] | null;
  readonly baseline?: Record<string, unknown> | null;
  readonly spend?: readonly Record<string, unknown>[] | null;
}

export function writeRunFixture(runsRoot: string, fixture: RunFixture): string {
  const dir = join(runsRoot, fixture.runId);
  mkdirSync(dir, { recursive: true });
  if (fixture.run !== null) {
    const run = {
      runId: fixture.runId,
      startedAt: FIXTURE_START,
      runHours: 6,
      activeSeconds: 6 * 3600,
      deadlineAt: "2026-12-22T22:00:00.000Z",
      maxUsd: 3,
      baseCommit: "0000000000000000000000000000000000000000",
      targetRepoPath: "/nonexistent/target",
      fakeModel: false,
      model: "openai:gpt-4o-mini",
      status: "stopped",
      ...fixture.run,
    };
    writeFileSync(join(dir, "run.json"), `${JSON.stringify(run, null, 2)}\n`, "utf8");
  }
  const lines = [...(fixture.events ?? []).map((event) => JSON.stringify(event)), ...(fixture.rawEventLines ?? [])];
  if (fixture.events || fixture.rawEventLines) writeFileSync(join(dir, "events.jsonl"), lines.length > 0 ? `${lines.join("\n")}\n` : "", "utf8");
  if (fixture.queue) {
    const db = new DatabaseSync(join(dir, "queue.sqlite"));
    db.exec(`CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, test_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL, claimed_by TEXT,
      lease_expires_at TEXT, attempts INTEGER NOT NULL DEFAULT 0, flake_rate REAL, category TEXT, notes TEXT, updated_at TEXT NOT NULL, last_checked_at TEXT)`);
    const insert = db.prepare("INSERT INTO tasks (test_id, state, attempts, flake_rate, category, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
    for (const row of fixture.queue) insert.run(row.testId, row.state, row.attempts ?? 0, row.flakeRate ?? null, row.category ?? null, FIXTURE_START);
    db.close();
  }
  if (fixture.baseline) writeFileSync(join(dir, "fixer-baseline.json"), JSON.stringify(fixture.baseline), "utf8");
  if (fixture.spend) writeFileSync(join(dir, "spend.jsonl"), fixture.spend.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
  return dir;
}

function git(cwd: string, args: readonly string[]): string {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: assertUnderWorkRoot(cwd), encoding: "utf8" }).trim();
}

/** A target repo with one base commit; returns its path and base hash. */
export function initTargetRepo(path: string, files: Readonly<Record<string, string>>): string {
  mkdirSync(path, { recursive: true });
  git(path, ["init", "-q", "-b", "main"]);
  writeFiles(path, files);
  git(path, ["add", "-A"]);
  git(path, ["commit", "-q", "-m", "base"]);
  return git(path, ["rev-parse", "HEAD"]);
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [relative, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, relative)), { recursive: true });
    writeFileSync(join(root, relative), content, "utf8");
  }
}

/** Commits `files` on a new branch off main, like a Night Shift fix commit; returns the commit hash. */
export function addFixBranch(repo: string, branch: string, files: Readonly<Record<string, string>>): string {
  git(repo, ["checkout", "-q", "-b", branch, "main"]);
  writeFiles(repo, files);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", `Night Shift: fix ${branch}`]);
  const hash = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["checkout", "-q", "main"]);
  return hash;
}
