import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { TestFrameworkAdapter } from "../adapters/types.js";
import type { EventLog } from "../events/EventLog.js";
import { checkoutDetached, resetWorktree } from "./gitOps.js";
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
  /** Logged to, one line per role (workspace_reused/workspace_created/workspace_recreated), if given. */
  readonly events?: Pick<EventLog, "write">;
}

/** What setupIsolatedWorkspaces did for one role's worktree; also the event `type` logged for it. */
export type WorkspaceOutcome = "workspace_reused" | "workspace_created" | "workspace_recreated";

export interface WorktreeHandle {
  readonly role: WorkerRole;
  /** The worktree root (the whole git worktree, e.g. drop2's copy). */
  readonly path: string;
  /** Where composer.json/phpunit.xml/tests actually live: path joined with appSubdir. */
  readonly appPath: string;
  readonly env: WorktreeEnv;
  /** phpunit.nightshift.xml inside appPath, or null if the target had no phpunit.xml to copy. */
  readonly phpunitConfigPath: string | null;
  /** Whether this call reused, created, or had to recreate the worktree (see WorkspaceOutcome). */
  readonly workspaceOutcome: WorkspaceOutcome;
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

export interface WorktreeListEntry {
  readonly path: string;
  readonly head: string | null;
  readonly branch: string | null;
  readonly detached: boolean;
  /** git considers this worktree's administrative data stale (its directory is gone). */
  readonly prunable: boolean;
}

/**
 * Parses `git worktree list --porcelain` output into structured entries. Porcelain records are
 * blank-line separated; each starts with a `worktree <path>` line, and known attribute lines
 * (`HEAD`, `branch`, `detached`, `locked`, `prunable`) follow until the next blank line or record.
 */
export function parseWorktreeListPorcelain(output: string): WorktreeListEntry[] {
  const entries: WorktreeListEntry[] = [];
  let current: { path: string; head: string | null; branch: string | null; detached: boolean; prunable: boolean } | null = null;
  const flush = (): void => {
    if (current) entries.push(current);
    current = null;
  };
  for (const line of output.split("\n")) {
    if (line === "") {
      flush();
    } else if (line.startsWith("worktree ")) {
      flush();
      current = { path: line.slice("worktree ".length), head: null, branch: null, detached: false, prunable: false };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length);
    } else if (current && line === "detached") {
      current.detached = true;
    } else if (current && (line === "prunable" || line.startsWith("prunable "))) {
      current.prunable = true;
    }
  }
  flush();
  return entries;
}

/** Lists every worktree git knows about for targetRepoPath, parsed from its own porcelain output. */
export function listWorktrees(targetRepoPath: string): WorktreeListEntry[] {
  return parseWorktreeListPorcelain(runGit(["worktree", "list", "--porcelain"], targetRepoPath));
}

/** Resolves symlinks when the path exists (matching git's own realpath'd porcelain output), else just normalizes it. */
function tryRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Throws unless candidate resolves to root itself or somewhere underneath it. */
function assertPathInsideRoot(root: string, candidate: string, action: string): void {
  const normalizedRoot = tryRealpath(root);
  const normalizedCandidate = tryRealpath(candidate);
  const rootWithSep = normalizedRoot.endsWith(sep) ? normalizedRoot : normalizedRoot + sep;
  if (normalizedCandidate !== normalizedRoot && !normalizedCandidate.startsWith(rootWithSep)) {
    throw new Error(
      `Refusing to ${action} "${candidate}" (resolves to "${normalizedCandidate}"): it is outside workRoot "${normalizedRoot}".`
    );
  }
}

/** True when worktreePath already looks like a real git worktree on disk (has a .git file/dir). */
function looksLikeWorktreeDir(worktreePath: string): boolean {
  return existsSync(join(worktreePath, ".git"));
}

/**
 * Classifies and, if needed, repairs one role's worktree before it is used, so a restarted run
 * (the pull-the-plug drill resumes mid-run) never calls `git worktree add` on a path git already
 * manages, and never silently rebuilds a worktree holding a Fixer's in-progress fix:
 *
 * - Registered in `git worktree list` and healthy (not prunable, `.git` present on disk): reused
 *   as is. The caller resets the Hunter's worktree to the pinned base commit separately; the
 *   Fixer's worktree and its `nightshift/fix-*` branch are left completely alone here, because the
 *   queue (not this module) knows whether a task is mid-fix on it.
 * - Registered but stale (prunable), or a directory sits at the path without being registered (or
 *   without looking like a worktree): `git worktree prune` clears git's own stale bookkeeping,
 *   then, only once the resolved path is confirmed to be inside workRoot, the directory is removed
 *   and a fresh worktree created at the pinned commit. Refuses (throws) instead of deleting
 *   anything that resolves outside workRoot.
 * - Missing entirely (no registration, no directory): a fresh worktree is created.
 */
function ensureRoleWorktree(options: IsolationOptions, worktreePath: string, baseCommit: string): WorkspaceOutcome {
  const registered = listWorktrees(options.targetRepoPath);
  const resolvedWorktreePath = tryRealpath(worktreePath);
  const entry = registered.find((candidate) => tryRealpath(candidate.path) === resolvedWorktreePath);
  const healthy = entry !== undefined && !entry.prunable && looksLikeWorktreeDir(worktreePath);

  if (healthy) {
    return "workspace_reused";
  }

  if (entry === undefined && !existsSync(worktreePath)) {
    createWorktree(options.targetRepoPath, worktreePath, baseCommit);
    return "workspace_created";
  }

  // Stale registration, or an unregistered/broken directory sitting at the path: prune git's own
  // bookkeeping first, then only remove the directory once it is confirmed to live inside workRoot.
  runGit(["worktree", "prune"], options.targetRepoPath);
  if (existsSync(worktreePath)) {
    assertPathInsideRoot(options.workRoot, worktreePath, "remove and recreate workspace");
    rmSync(worktreePath, { recursive: true, force: true });
  }
  createWorktree(options.targetRepoPath, worktreePath, baseCommit);
  return "workspace_recreated";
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
function buildEnvTestingContents(
  options: Pick<IsolationOptions, "targetRepoPath" | "appSubdir" | "dbHost" | "dbPort" | "redisHost" | "redisPort">,
  env: WorktreeEnv
): string {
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
  return `${lines.join("\n")}\n`;
}

/**
 * Idempotent: only rewrites .env.testing when its computed contents actually differ from what is
 * already on disk, so a resumed run's second call leaves an unchanged worktree's mtime (and any
 * tooling watching it) alone, while a config change (a new Redis/DB host or port) still takes
 * effect immediately.
 */
export function writeEnvTesting(
  appPath: string,
  env: WorktreeEnv,
  options: Pick<IsolationOptions, "targetRepoPath" | "appSubdir" | "dbHost" | "dbPort" | "redisHost" | "redisPort">
): string {
  mkdirSync(appPath, { recursive: true });
  const contents = buildEnvTestingContents(options, env);
  const envPath = join(appPath, ".env.testing");
  const existing = existsSync(envPath) ? readFileSync(envPath, "utf8") : null;
  if (existing !== contents) {
    writeFileSync(envPath, contents, "utf8");
  }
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

/**
 * Sets up one isolated worktree per role, all pinned to the same base commit, each with its own
 * .env.testing and a vendor/ symlink. This is the only function the supervisor calls to prepare
 * Hunter's and Fixer's workspaces; every path and config value it returns is specific to one role.
 *
 * Idempotent by design, because the pull-the-plug drill restarts a run mid-flight: `ensureRoleWorktree`
 * classifies each role's path against `git worktree list --porcelain` and reuses, recreates, or
 * creates it (see WorkspaceOutcome). On reuse, the Hunter's worktree is reset to the pinned base
 * commit with a clean checkout (discarding any leftover scratch state), while the Fixer's worktree
 * and its `nightshift/fix-*` branch are left exactly as they are — the queue, not this module,
 * knows which task was mid-fix on it. vendor/ and .env.testing are both reused when already present
 * and correct: linkVendor() no-ops if the symlink exists, and writeEnvTesting() only rewrites when
 * its computed contents actually differ from what is on disk. One event is logged per role
 * (workspace_reused / workspace_created / workspace_recreated) when `options.events` is given.
 */
export function setupIsolatedWorkspaces(options: IsolationOptions): WorktreeHandle[] {
  mkdirSync(options.workRoot, { recursive: true });
  return WORKER_ROLES.map((role) => {
    const worktreePath = join(options.workRoot, role);
    const workspaceOutcome = ensureRoleWorktree(options, worktreePath, options.baseCommit);
    options.events?.write({
      agent: "supervisor",
      task: null,
      type: workspaceOutcome,
      detail: `role=${role} path=${worktreePath}`,
    });
    if (role === "hunter" && workspaceOutcome === "workspace_reused") {
      // Clean checkout at the pinned base commit: the Hunter never commits anything of its own, so
      // any leftover scratch state from an earlier attempt (or process) is discarded, not carried
      // forward. The Fixer is deliberately never touched this way; see ensureRoleWorktree's doc.
      resetWorktree(worktreePath);
      checkoutDetached(worktreePath, options.baseCommit);
    }
    const appPath = join(worktreePath, options.appSubdir);
    const env = worktreeEnv(role, options);
    writeEnvTesting(appPath, env, options);
    linkVendor(options.targetRepoPath, appPath, options.appSubdir);
    const phpunitConfigPath = writeNightShiftPhpunitConfig(appPath);
    options.adapter?.setup(appPath);
    return { role, path: worktreePath, appPath, env, phpunitConfigPath, workspaceOutcome };
  });
}
