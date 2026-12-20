import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type WorkerRole = "hunter" | "fixer";

export const WORKER_ROLES: readonly WorkerRole[] = ["hunter", "fixer"];

/**
 * Redis logical DB numbers reserved for Night Shift's own isolated worktrees. Drop's own
 * phpunit.xml already reserves 0 (dev), 1 (cache) and 11 (Drop's own tests); these stay clear
 * of all three so a Night Shift run can never collide with a developer's own Redis state.
 */
const ROLE_REDIS_DB: Record<WorkerRole, number> = { hunter: 12, fixer: 13 };

export interface WorktreeEnv {
  readonly dbDatabase: string;
  readonly cachePrefix: string;
  readonly redisKeyPrefix: string;
  readonly redisDb: number;
  readonly queueName: string;
}

export interface IsolationOptions {
  readonly targetRepoPath: string;
  /** Directory that will hold one subdirectory per role, e.g. <nightShiftRoot>/.work. */
  readonly workRoot: string;
  /** The one commit every role's worktree is pinned to, so Hunter and Fixer see the same code. */
  readonly baseCommit: string;
  readonly dbPrefix: string;
  readonly cachePrefix: string;
  readonly redisPrefix: string;
  readonly queuePrefix: string;
}

export interface WorktreeHandle {
  readonly role: WorkerRole;
  readonly path: string;
  readonly env: WorktreeEnv;
}

// Resolved through PATH by design: git's install location varies by OS and package manager, and
// this project's whole job is to drive the git binary already on the operator's machine, with
// fixed, non-interpolated arguments (never user input), so a PATH-injection reading does not apply.
function runGit(args: readonly string[], cwd: string): string {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Resolves ref (default HEAD) to a full commit SHA, so the pin is unambiguous and stable. */
export function resolvePinnedCommit(targetRepoPath: string, ref = "HEAD"): string {
  return runGit(["rev-parse", ref], targetRepoPath);
}

/**
 * Creates a git worktree at worktreePath, checked out detached at commit. Detached checkouts of
 * the same commit can coexist in several worktrees at once; a branch checkout cannot.
 */
export function createWorktree(targetRepoPath: string, worktreePath: string, commit: string): void {
  mkdirSync(dirname(worktreePath), { recursive: true });
  runGit(["worktree", "add", "--detach", worktreePath, commit], targetRepoPath);
}

export function removeWorktree(targetRepoPath: string, worktreePath: string): void {
  runGit(["worktree", "remove", "--force", worktreePath], targetRepoPath);
}

/** Builds the per-role env values. Each field is namespaced so no two roles ever share state. */
export function worktreeEnv(role: WorkerRole, options: IsolationOptions): WorktreeEnv {
  return {
    dbDatabase: `${options.dbPrefix}${role}`,
    cachePrefix: `${options.cachePrefix}${role}_`,
    redisKeyPrefix: `${options.redisPrefix}${role}:`,
    redisDb: ROLE_REDIS_DB[role],
    queueName: `${options.queuePrefix}${role}`,
  };
}

/** Writes a worktree's own .env.testing, which its test run must be launched with. */
export function writeEnvTesting(worktreePath: string, env: WorktreeEnv): string {
  mkdirSync(worktreePath, { recursive: true });
  const envPath = join(worktreePath, ".env.testing");
  const lines = [
    "APP_ENV=testing",
    `DB_DATABASE=${env.dbDatabase}`,
    `REDIS_DB=${env.redisDb}`,
    `CACHE_PREFIX=${env.cachePrefix}`,
    `NIGHTSHIFT_REDIS_PREFIX=${env.redisKeyPrefix}`,
    `QUEUE_CONNECTION=${env.queueName}`,
  ];
  writeFileSync(envPath, `${lines.join("\n")}\n`, "utf8");
  return envPath;
}

/**
 * Sets up one isolated worktree per role, all pinned to the same base commit, each with its own
 * .env.testing. This is the only function the supervisor calls to prepare Hunter's and Fixer's
 * workspaces; every path and config value it returns is specific to one role.
 */
export function setupIsolatedWorkspaces(options: IsolationOptions): WorktreeHandle[] {
  mkdirSync(options.workRoot, { recursive: true });
  return WORKER_ROLES.map((role) => {
    const worktreePath = join(options.workRoot, role);
    createWorktree(options.targetRepoPath, worktreePath, options.baseCommit);
    const env = worktreeEnv(role, options);
    writeEnvTesting(worktreePath, env);
    return { role, path: worktreePath, env };
  });
}
