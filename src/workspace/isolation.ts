import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestFrameworkAdapter } from "../adapters/types.js";
import { readDotenvFile } from "./dotenv.js";
import { writeNightShiftPhpunitConfig } from "./phpunitConfig.js";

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
  /** Subdirectory of the target repo holding composer.json/phpunit.xml/tests, e.g. "backend". */
  readonly appSubdir: string;
  /** Host:port Night Shift's own test runs use to reach the target's MySQL and Redis. */
  readonly dbHost: string;
  readonly dbPort: number;
  readonly redisHost: string;
  readonly redisPort: number;
  /**
   * The target's selected TestFrameworkAdapter, for its own per-worktree setup() beyond the
   * Pest-specific vendor/ symlink and phpunit.nightshift.xml generation this function already does
   * unconditionally below (kept unconditional for backward compatibility with every caller that
   * predates the adapter interface). Omit for Pest/Drop, whose setup() is a no-op for exactly that
   * reason; a non-Pest adapter with real per-worktree work should pass itself here.
   */
  readonly adapter?: TestFrameworkAdapter;
}

export interface WorktreeHandle {
  readonly role: WorkerRole;
  /** The worktree root (the whole git worktree, e.g. drop2's copy). */
  readonly path: string;
  /** Where composer.json/phpunit.xml/tests actually live: path joined with appSubdir. */
  readonly appPath: string;
  readonly env: WorktreeEnv;
  /** phpunit.nightshift.xml inside appPath, or null if the target had no phpunit.xml to copy. */
  readonly phpunitConfigPath: string | null;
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

/** Config keys copied verbatim from the target's own .env so the app still boots (e.g. APP_KEY). */
const PASSTHROUGH_ENV_KEYS = [
  "APP_KEY",
  "APP_NAME",
  "DB_CONNECTION",
  "REDIS_CLIENT",
  "REDIS_PASSWORD",
  "SESSION_DRIVER",
  "BROADCAST_CONNECTION",
  "OCTANE_SERVER",
] as const;

/**
 * Writes a worktree's own .env.testing, inside its appSubdir, which its test run must be launched
 * with. Laravel loads .env.testing *instead of* .env (not merged with it) once APP_ENV=testing, so
 * every value the app needs to boot (APP_KEY first) must be copied forward from the target's real
 * .env, then overridden with this worktree's isolated database/cache/redis/queue names and with
 * host:port values that resolve from outside the target's own Docker network.
 */
export function writeEnvTesting(
  appPath: string,
  env: WorktreeEnv,
  options: Pick<IsolationOptions, "targetRepoPath" | "appSubdir" | "dbHost" | "dbPort" | "redisHost" | "redisPort">
): string {
  mkdirSync(appPath, { recursive: true });
  const sourceEnvPath = join(options.targetRepoPath, options.appSubdir, ".env");
  const sourceEnv = readDotenvFile(sourceEnvPath);

  const lines = ["APP_ENV=testing"];
  for (const key of PASSTHROUGH_ENV_KEYS) {
    if (sourceEnv[key] !== undefined) lines.push(`${key}=${sourceEnv[key]}`);
  }
  lines.push(
    `DB_HOST=${options.dbHost}`,
    `DB_PORT=${options.dbPort}`,
    `DB_DATABASE=${env.dbDatabase}`,
    `REDIS_HOST=${options.redisHost}`,
    `REDIS_PORT=${options.redisPort}`,
    `REDIS_DB=${env.redisDb}`,
    `CACHE_STORE=redis`,
    `CACHE_PREFIX=${env.cachePrefix}`,
    `NIGHTSHIFT_REDIS_PREFIX=${env.redisKeyPrefix}`,
    `QUEUE_CONNECTION=${env.queueName}`
  );
  const envPath = join(appPath, ".env.testing");
  writeFileSync(envPath, `${lines.join("\n")}\n`, "utf8");
  return envPath;
}

/**
 * Symlinks the app's vendor/ directory from the target's own checkout into the worktree's app
 * directory. git worktree only brings tracked files; vendor/ is gitignored, so without this every
 * worktree would need its own `composer install` (slow, and a network install the brief reserves
 * for the operator's approval). Both worktrees are pinned to the same commit, so the same
 * composer.lock applies, and sharing the directory read-only this way is safe: neither Hunter
 * (no write tool) nor Fixer (sandboxed away from vendor/) can edit it.
 */
export function linkVendor(targetRepoPath: string, appPath: string, appSubdir: string): void {
  const vendorLink = join(appPath, "vendor");
  if (existsSync(vendorLink)) return;
  const sourceVendor = join(targetRepoPath, appSubdir, "vendor");
  if (!existsSync(sourceVendor)) return; // nothing to link yet; the caller's own composer install still runs normally
  symlinkSync(sourceVendor, vendorLink, "dir");
}

/** True when worktreePath already looks like a git worktree (has a .git file/dir), so --resume skips re-creating it. */
function isExistingWorktree(worktreePath: string): boolean {
  return existsSync(join(worktreePath, ".git"));
}

/**
 * Sets up one isolated worktree per role, all pinned to the same base commit, each with its own
 * .env.testing and a vendor/ symlink. This is the only function the supervisor calls to prepare
 * Hunter's and Fixer's workspaces; every path and config value it returns is specific to one role.
 *
 * Idempotent by design: a worktree that already exists (a --resume of an earlier run) is reused
 * as is — its own branch/edits are left untouched — rather than recreated, since `git worktree
 * add` refuses an existing path. .env.testing and the generated phpunit config are rewritten
 * every call regardless, so a changed Redis/DB host or port takes effect on resume too.
 */
export function setupIsolatedWorkspaces(options: IsolationOptions): WorktreeHandle[] {
  mkdirSync(options.workRoot, { recursive: true });
  return WORKER_ROLES.map((role) => {
    const worktreePath = join(options.workRoot, role);
    if (!isExistingWorktree(worktreePath)) {
      createWorktree(options.targetRepoPath, worktreePath, options.baseCommit);
    }
    const appPath = join(worktreePath, options.appSubdir);
    const env = worktreeEnv(role, options);
    writeEnvTesting(appPath, env, options);
    linkVendor(options.targetRepoPath, appPath, options.appSubdir);
    const phpunitConfigPath = writeNightShiftPhpunitConfig(appPath);
    options.adapter?.setup(appPath);
    return { role, path: worktreePath, appPath, env, phpunitConfigPath };
  });
}
