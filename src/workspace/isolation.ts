import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { TestFrameworkAdapter } from "../adapters/types.js";
import type { EventLog } from "../events/EventLog.js";
import { classToFilePath, type Psr4Mapping } from "../fixer/classFilePath.js";
import { cloneTargetAssets } from "./cloneAssets.js";
import { checkoutDetached, resetWorktree } from "./gitOps.js";
import { readDotenvFile } from "./dotenv.js";
import { writeNightShiftPhpunitConfig } from "./phpunitConfig.js";

/** The Laravel class every Drop-style app has, used by default as the vendor-isolation canary. */
const DEFAULT_VENDOR_CANARY_CLASS = "App\\Providers\\AppServiceProvider";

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
  /**
   * Directory that will hold one subdirectory per role, e.g. <nightShiftRoot>/.work. May be
   * relative; it is resolved against `nightShiftRoot` (default `process.cwd()`), never against
   * `targetRepoPath` -- a worktree path built relative to the wrong base is exactly how worktrees
   * previously ended up created inside the target repo itself (git resolves a relative `worktree
   * add` destination against the `-C`/`cwd` it was run with, which is targetRepoPath, not Night
   * Shift's own cwd).
   */
  readonly workRoot: string;
  /** Base directory workRoot resolves against when relative. Defaults to `process.cwd()`; a test
   *  injection point so resolution never depends on where the test runner itself happens to run. */
  readonly nightShiftRoot?: string;
  /**
   * Extra absolute repo roots a worktree destination must never resolve into, in addition to
   * targetRepoPath (config's PROTECTED_REPO_PATHS). Checked by realpath, so a symlink
   * cannot be used to route around the guard.
   */
  readonly protectedRepoPaths?: readonly string[];
  /**
   * TARGET_CLONE_PATHS: repo-relative untracked/ignored paths cloned (never symlinked) into each
   * worktree after it is created or reused; see cloneAssets.ts.
   */
  readonly clonePaths?: readonly string[];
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
  /**
   * Fully-qualified PHP class the startup vendor-isolation check resolves through the worktree's
   * own generated autoload_psr4.php, to confirm the autoloader was actually regenerated for this
   * worktree rather than still pointing at a copy's origin. Defaults to Drop's own
   * App\Providers\AppServiceProvider; override for a target whose app root uses a different class.
   */
  readonly vendorCanaryClass?: string;
  /** Test injection points for materializeVendor; production code never needs to set these. */
  readonly vendorPlatform?: NodeJS.Platform;
  readonly runCp?: (source: string, dest: string) => void;
  readonly runComposer?: (args: readonly string[], cwd: string) => void;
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
  // Hard guard, not just a convention: git resolves a relative destination against the `cwd` it was
  // run with below (targetRepoPath, via `-C`-equivalent), never against Night Shift's own cwd -- a
  // relative path here is exactly the bug that put worktrees inside the target repo. Every caller
  // must resolve to absolute first (setupIsolatedWorkspaces always does).
  if (!isAbsolute(worktreePath)) {
    throw new Error(`createWorktree: worktreePath must be absolute; got "${worktreePath}". Resolve it before calling.`);
  }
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
 * The hard guard behind every worktree destination this module builds, run before any worktree is
 * created or moved (for both the fresh-create and recreate paths): the destination must resolve
 * (by realpath, so a symlink cannot route around it) inside Night Shift's own `workRootAbs`, and
 * must not resolve inside the target repo's own checkout or any `options.protectedRepoPaths` entry
 * (config's PROTECTED_REPO_PATHS). This is the backstop against a misconfigured or relative workRoot
 * ever landing a worktree inside the target repo (or another protected repo) again.
 */
function assertWorktreeDestinationSafe(options: IsolationOptions, workRootAbs: string, worktreePath: string): void {
  if (!isAbsolute(worktreePath)) {
    throw new Error(`Refusing to use a non-absolute worktree destination "${worktreePath}".`);
  }
  const realCandidate = tryRealpath(worktreePath);
  const protectedRoots = [options.targetRepoPath, ...(options.protectedRepoPaths ?? [])];
  for (const protectedPath of protectedRoots) {
    const realProtected = tryRealpath(protectedPath);
    if (realCandidate === realProtected || isPathInside(realProtected, realCandidate)) {
      throw new Error(
        `Refusing to use "${worktreePath}" as a worktree destination: it resolves to "${realCandidate}", inside a protected repo ("${realProtected}"). Worktrees must live under Night Shift's own workRoot, never inside the target repo or another protected repo.`
      );
    }
  }
  assertPathInsideRoot(workRootAbs, worktreePath, "use as a worktree destination");
}

/**
 * Logs one `foreign_worktree_detected` event per worktree `git worktree list` already knows about
 * under the target repo that this run neither owns (its path is not one of `ownedPaths`) nor is the
 * target repo's own main checkout (always the first entry in git's porcelain output). A foreign
 * worktree is not an error -- it may be a developer's own manual worktree -- so this only warns,
 * never halts; it runs once, before this run creates or reuses anything, so "this run" always means
 * exactly this call's own hunter/fixer paths.
 */
function preflightWarnForeignWorktrees(options: IsolationOptions, ownedPaths: readonly string[]): void {
  const registered = listWorktrees(options.targetRepoPath);
  if (registered.length === 0) return;
  const mainWorktreeRealPath = tryRealpath(registered[0]!.path); // git's porcelain output always lists the main checkout first
  const ownedRealPaths = new Set(ownedPaths.map((path) => tryRealpath(path)));
  for (const entry of registered) {
    const realPath = tryRealpath(entry.path);
    if (realPath === mainWorktreeRealPath || ownedRealPaths.has(realPath)) continue;
    options.events?.write({
      agent: "supervisor",
      task: null,
      type: "foreign_worktree_detected",
      detail: `path=${entry.path} is a worktree of the target repo that this Night Shift run did not create; verify it is expected.`,
    });
  }
}

/**
 * Classifies and, if needed, repairs one role's worktree before it is used, so a restarted run
 * (the pull-the-plug drill resumes mid-run) never calls `git worktree add` on a path git already
 * manages, and never silently rebuilds a worktree holding a Fixer's in-progress fix. Paths are
 * compared by realpath against `git worktree list --porcelain`'s own paths, since that is what git
 * itself resolves symlinks against.
 *
 * - Registered in `git worktree list` and healthy (not prunable, `.git` present on disk): reused
 *   as is. The caller resets the Hunter's worktree to the pinned base commit separately; the
 *   Fixer's worktree and its `nightshift/fix-*` branch are left completely alone here, because the
 *   queue (not this module) knows whether a task is mid-fix on it.
 * - Registered but stale, or a directory sits at the path without being registered, or without
 *   looking like a worktree: `git worktree prune` first clears any registration whose directory is
 *   already gone. If a directory still sits at the path afterward (an unregistered directory, or a
 *   registered-but-broken worktree whose directory git does not yet consider missing), it is never
 *   deleted -- only renamed aside to `<role>.stale-<unix-ms>` next to it (refusing, instead, if the
 *   resolved path is outside workRoot), so forensics on it stay possible. `git worktree prune` runs
 *   once more right after the rename: moving the directory away is what makes git itself notice a
 *   registered worktree's directory is now missing and drop that stale registration -- skipping
 *   this second prune is exactly what used to make the following `git worktree add` fail with
 *   "already exists" (git still reference-counted the old path even though it had just been
 *   emptied). Only then is a fresh worktree created at the pinned commit.
 * - Missing entirely (no registration, no directory): a fresh worktree is created.
 */
function ensureRoleWorktree(
  options: IsolationOptions,
  role: WorkerRole,
  worktreePath: string,
  workRootAbs: string,
  baseCommit: string
): WorkspaceOutcome {
  const registered = listWorktrees(options.targetRepoPath);
  const resolvedWorktreePath = tryRealpath(worktreePath);
  const entry = registered.find((candidate) => tryRealpath(candidate.path) === resolvedWorktreePath);
  const healthy = entry !== undefined && !entry.prunable && looksLikeWorktreeDir(worktreePath);

  if (healthy) {
    return "workspace_reused";
  }

  const hadSomethingAtPath = entry !== undefined || existsSync(worktreePath);

  // Clears any registration git already considers stale (its directory already gone); harmless,
  // including as a no-op, in every other case.
  runGit(["worktree", "prune"], options.targetRepoPath);

  if (existsSync(worktreePath)) {
    // A directory still sits here -- either never registered at all, or registered but unhealthy
    // (the prune above only clears a registration whose directory is gone, never one that exists
    // but looks broken). Move it aside rather than delete it, so nothing already on disk is lost,
    // and refuse outright if the resolved path somehow lands outside workRoot.
    assertPathInsideRoot(workRootAbs, worktreePath, "move aside stale workspace");
    const stalePath = join(dirname(worktreePath), `${role}.stale-${Date.now()}`);
    renameSync(worktreePath, stalePath);
    // The directory git had registered at worktreePath, if any, is now gone from that path: prune
    // again so git drops that now-stale registration before `git worktree add` tries to reclaim
    // the same path (without this, git still treats the path as claimed and `add` fails).
    runGit(["worktree", "prune"], options.targetRepoPath);
  }

  createWorktree(options.targetRepoPath, worktreePath, baseCommit);
  return hadSomethingAtPath ? "workspace_recreated" : "workspace_created";
}

/** Builds the per-role env values. Each field is namespaced so no two roles ever share state. */
export function worktreeEnv(
  role: WorkerRole,
  options: Pick<IsolationOptions, "dbPrefix" | "cachePrefix" | "redisPrefix" | "queuePrefix">
): WorktreeEnv {
  return {
    dbDatabase: `${options.dbPrefix}${role}`,
    cachePrefix: `${options.cachePrefix}${role}_`,
    redisKeyPrefix: `${options.redisPrefix}${role}:`,
    redisDb: ROLE_REDIS_DB[role],
    queueName: `${options.queuePrefix}${role}`,
  };
}

/** Credential keys an operator may add to a worktree's .env.testing; kept across regeneration. */
const PRESERVED_OPERATOR_KEYS = ["DB_USERNAME", "DB_PASSWORD"] as const;

/** Config keys copied verbatim from the target's own .env so the app still boots (e.g. APP_KEY). */
const PASSTHROUGH_ENV_KEYS = [
  "APP_KEY",
  "APP_NAME",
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
 *
 * Only isolation values are overridden: DB_CONNECTION, CACHE_STORE and QUEUE_CONNECTION are never
 * written, so the target's own phpunit.xml choices (mysql, array, sync for Drop) stay in force.
 * DB_USERNAME / DB_PASSWORD lines an operator added to an existing .env.testing are carried over
 * unchanged (Night Shift itself passes credentials only through the child env, never this file).
 */
function buildEnvTestingContents(
  options: Pick<IsolationOptions, "targetRepoPath" | "appSubdir" | "dbHost" | "dbPort" | "redisHost" | "redisPort">,
  env: WorktreeEnv,
  existingContents: string | null = null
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
    `REDIS_PREFIX=${env.redisKeyPrefix}`,
    `CACHE_PREFIX=${env.cachePrefix}`,
    `REDIS_QUEUE=${env.queueName}`,
    `DB_QUEUE=${env.queueName}`
  );
  if (existingContents !== null) {
    for (const rawLine of existingContents.split(/\r?\n/)) {
      const key = rawLine.split("=", 1)[0]?.trim() ?? "";
      if ((PRESERVED_OPERATOR_KEYS as readonly string[]).includes(key)) lines.push(rawLine);
    }
  }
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
  const envPath = join(appPath, ".env.testing");
  const existing = existsSync(envPath) ? readFileSync(envPath, "utf8") : null;
  const contents = buildEnvTestingContents(options, env, existing);
  if (existing !== contents) {
    writeFileSync(envPath, contents, "utf8");
  }
  return envPath;
}

/** Test injection point for materializeVendor's macOS clone step; the real default below. */
export type RunCp = (source: string, dest: string) => void;
/** Test injection point for materializeVendor's composer install/dump-autoload steps; the real default below. */
export type RunComposer = (args: readonly string[], cwd: string) => void;

// cp -Rc: a recursive copy, cloning each file with APFS copy-on-write where the filesystem
// supports it (macOS only). Resolved through PATH by the same reasoning as runGit above: a fixed
// binary name with fixed/caller-built arguments, never raw user/model text.
function defaultRunCp(source: string, dest: string): void {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  execFileSync("cp", ["-Rc", source, dest]);
}

// Resolved through PATH for the same reason as defaultRunCp; args are always one of this file's
// own fixed arrays, never model/user-supplied text.
function defaultRunComposer(args: readonly string[], cwd: string): void {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  execFileSync("composer", args, { cwd, stdio: "ignore" });
}

export interface MaterializeVendorOptions {
  /** Test injection point; defaults to process.platform. */
  readonly platform?: NodeJS.Platform;
  readonly runCp?: RunCp;
  readonly runComposer?: RunComposer;
}

/**
 * Gives one worktree's appPath its own real vendor/ directory -- never a symlink back into the
 * target repo's checkout. A symlink let Hunter and Fixer read the target's own vendor/ through
 * this worktree, and anything that resolves symlinks before writing (some package install/cache
 * steps do) could then write into the target repo's real checkout through what looks like an
 * isolated path. On macOS, cloning with `cp -Rc` (APFS copy-on-write) is close to free and gives a
 * real, independent directory; everywhere else (and if the target has no vendor/ yet to clone from)
 * a real `composer install --no-scripts` builds one from this worktree's own composer.json/
 * composer.lock, skipping Composer's package scripts since nothing here should run arbitrary code
 * from a lockfile. `composer dump-autoload` always runs afterward for a composer project, so the
 * autoloader is regenerated fresh for this worktree's own path rather than trusted to still be
 * correct after being copied or installed. Idempotent: a vendor/ that is already a real directory
 * (not a symlink) is reused untouched; a leftover symlink from the old setup is removed first.
 */
export function materializeVendor(
  targetRepoPath: string,
  appPath: string,
  appSubdir: string,
  options: MaterializeVendorOptions = {}
): void {
  const vendorPath = join(appPath, "vendor");
  if (existsSync(vendorPath)) {
    if (!lstatSync(vendorPath).isSymbolicLink()) return; // already a real directory; reuse as is
    rmSync(vendorPath); // migrating from the old symlink-based setup
  }

  const platform = options.platform ?? process.platform;
  const runCp = options.runCp ?? defaultRunCp;
  const runComposer = options.runComposer ?? defaultRunComposer;
  const sourceVendor = join(targetRepoPath, appSubdir, "vendor");
  const hasComposerJson = existsSync(join(appPath, "composer.json"));

  let materialized = false;
  if (platform === "darwin" && existsSync(sourceVendor)) {
    runCp(sourceVendor, vendorPath);
    materialized = true;
  } else if (hasComposerJson) {
    runComposer(["install", "--no-scripts", "--no-interaction"], appPath);
    materialized = true;
  }

  if (materialized && hasComposerJson) {
    runComposer(["dump-autoload"], appPath);
  }
}

export type IntegrityOptions = Pick<
  IsolationOptions,
  "targetRepoPath" | "appSubdir" | "dbHost" | "dbPort" | "redisHost" | "redisPort" | "vendorPlatform" | "runCp" | "runComposer"
>;

/**
 * The quick post-reset integrity check: phpunit.nightshift.xml, .env.testing and vendor/ must all
 * exist in appPath. Any that is missing is regenerated the same way setupIsolatedWorkspaces made it
 * (phpunit.nightshift.xml only when the worktree has a phpunit.xml to derive it from; vendor/ only
 * when materializeVendor has something to build it from). Returns the names it had to regenerate,
 * so the caller can log a repair -- an empty list means nothing was missing.
 *
 * `refreshConfig` also rewrites a phpunit.nightshift.xml that no longer matches phpunit.xml: one
 * derived from an older commit can lack a whole test suite (run-20261222-112808's Fixer found no
 * tests/Flaky). Pass it only at the pinned commit, so an agent's edit to phpunit.xml never counts.
 */
export function ensureWorktreeIntegrity(
  appPath: string,
  env: WorktreeEnv,
  options: IntegrityOptions,
  { refreshConfig = false }: { readonly refreshConfig?: boolean } = {}
): string[] {
  const repaired: string[] = [];
  const configPath = join(appPath, "phpunit.nightshift.xml");
  const previousConfig = existsSync(configPath) ? readFileSync(configPath, "utf8") : null;
  if ((previousConfig === null || refreshConfig) && writeNightShiftPhpunitConfig(appPath) !== null) {
    if (readFileSync(configPath, "utf8") !== previousConfig) repaired.push("phpunit.nightshift.xml");
  }
  if (!existsSync(join(appPath, ".env.testing"))) {
    writeEnvTesting(appPath, env, options);
    repaired.push(".env.testing");
  }
  if (!existsSync(join(appPath, "vendor"))) {
    materializeVendor(options.targetRepoPath, appPath, options.appSubdir, {
      ...(options.vendorPlatform !== undefined ? { platform: options.vendorPlatform } : {}),
      ...(options.runCp ? { runCp: options.runCp } : {}),
      ...(options.runComposer ? { runComposer: options.runComposer } : {}),
    });
    if (existsSync(join(appPath, "vendor"))) repaired.push("vendor/");
  }
  return repaired;
}

/**
 * Parses vendor/composer/autoload_psr4.php (Composer's own generated PSR-4 map) into the same
 * {@link Psr4Mapping} shape classFilePath.ts already uses, by regexing composer's fixed generated
 * format (`'Prefix\\' => array($baseDir . '/relative/path', ...)`) rather than evaluating PHP.
 * Returns [] if the file is missing (composer dump-autoload never ran, or this isn't a composer
 * project at all), so a caller degrades to "no mapping found" instead of throwing.
 */
export function parseComposerPsr4Mappings(appPath: string): Psr4Mapping[] {
  const autoloadPath = join(appPath, "vendor", "composer", "autoload_psr4.php");
  if (!existsSync(autoloadPath)) return [];
  const contents = readFileSync(autoloadPath, "utf8");
  const mappings: Psr4Mapping[] = [];
  const entryPattern = /'((?:\\.|[^'\\])*)'\s*=>\s*array\(([^)]*)\)/g;
  let entryMatch: RegExpExecArray | null;
  while ((entryMatch = entryPattern.exec(contents)) !== null) {
    const rawPrefix = entryMatch[1] ?? "";
    const arrayBody = entryMatch[2] ?? "";
    const prefix = rawPrefix.replace(/\\\\/g, "\\");
    const pathMatch = /\$baseDir\s*\.\s*'((?:\\.|[^'\\])*)'/.exec(arrayBody);
    if (!pathMatch) continue;
    const rawPath = pathMatch[1] ?? "";
    const relativePath = rawPath.replace(/\\\\/g, "\\").replace(/^\//, "");
    mappings.push({ prefix, path: relativePath });
  }
  return mappings;
}

export interface VendorIsolationCheck {
  readonly ok: boolean;
  readonly detail: string;
}

/** Throws unless `candidate`'s realpath is `root`'s realpath or somewhere underneath it. */
function isPathInside(root: string, candidate: string): boolean {
  const rootWithSep = root.endsWith(sep) ? root : root + sep;
  return candidate === root || candidate.startsWith(rootWithSep);
}

/**
 * The startup vendor-isolation check: realpath(vendor) must resolve inside this worktree (never a
 * symlink or any other indirection pointing at the target repo's own checkout or another role's
 * worktree), and a canary PHP class -- resolved through this worktree's own generated
 * autoload_psr4.php, never assumed -- must resolve to a file that also lives inside this worktree.
 * Together they catch both a leftover symlink (the first check) and a vendor/ that was copied but
 * never had its autoloader regenerated for this path, or whose canary class is simply missing (the
 * second), before any test ever runs. Returns a result rather than throwing, so the caller decides
 * how to log and halt.
 */
export function verifyVendorIsolation(
  worktreePath: string,
  appPath: string,
  canaryClass: string = DEFAULT_VENDOR_CANARY_CLASS
): VendorIsolationCheck {
  const vendorPath = join(appPath, "vendor");
  if (!existsSync(vendorPath)) {
    return { ok: false, detail: `vendor/ does not exist at "${vendorPath}".` };
  }

  let realVendor: string;
  let realWorktree: string;
  try {
    realVendor = realpathSync(vendorPath);
    realWorktree = realpathSync(worktreePath);
  } catch (error) {
    return { ok: false, detail: `Could not resolve real paths for the vendor isolation check: ${(error as Error).message}` };
  }

  if (!isPathInside(realWorktree, realVendor)) {
    return {
      ok: false,
      detail: `vendor/ at "${vendorPath}" resolves to "${realVendor}", outside this worktree ("${realWorktree}"). Refusing to use a vendor/ shared with the target repo or another worktree.`,
    };
  }

  const mappings = parseComposerPsr4Mappings(appPath);
  if (mappings.length === 0) {
    return {
      ok: false,
      detail: `No PSR-4 mappings found in "${join(vendorPath, "composer", "autoload_psr4.php")}"; composer dump-autoload may never have run for this worktree.`,
    };
  }

  const relativeFile = classToFilePath(canaryClass, mappings);
  if (!relativeFile) {
    return { ok: false, detail: `No autoload mapping in this worktree covers the canary class "${canaryClass}".` };
  }

  const canaryPath = join(appPath, relativeFile);
  if (!existsSync(canaryPath)) {
    return {
      ok: false,
      detail: `Canary autoload check failed: "${canaryClass}" should resolve to "${canaryPath}", which does not exist.`,
    };
  }

  let realCanary: string;
  try {
    realCanary = realpathSync(canaryPath);
  } catch (error) {
    return { ok: false, detail: `Could not resolve the real path of the canary file "${canaryPath}": ${(error as Error).message}` };
  }

  if (!isPathInside(realWorktree, realCanary)) {
    return {
      ok: false,
      detail: `Canary autoload check failed: "${canaryClass}" resolves to "${realCanary}", outside this worktree ("${realWorktree}").`,
    };
  }

  return { ok: true, detail: `vendor/ and canary class "${canaryClass}" both resolve inside "${realWorktree}".` };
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
 * and correct: materializeVendor() no-ops on an existing real directory, and writeEnvTesting() only
 * rewrites when its computed contents actually differ from what is on disk. One event is logged per
 * role (workspace_reused / workspace_created / workspace_recreated) when `options.events` is given.
 *
 * For a composer project (appPath has its own composer.json), vendor/ is always materialized as a
 * real directory via materializeVendor(), then verified with verifyVendorIsolation() before this
 * function returns: a worktree that fails either check (vendor/ resolving outside itself, or its
 * canary class not resolving inside it) throws immediately, halting setup before any worker ever
 * starts on it, with the specific reason in the thrown error and (if `options.events` is given) a
 * matching `vendor_isolation_check_failed` event.
 *
 * Every worktree destination is built absolute -- `resolve(nightShiftRoot, workRoot, role)`, never
 * a bare relative join -- and checked by `assertWorktreeDestinationSafe` before anything touches
 * disk: refused if it resolves inside the target repo, any protected repo, or outside workRoot
 * itself. A relative path handed to git's own `worktree add` resolves against the `cwd` that
 * command runs with (the target repo), not Night Shift's own cwd, which is exactly how worktrees
 * previously ended up created inside the target repo. `preflightWarnForeignWorktrees` also runs
 * once up front, logging (never halting on) any worktree `git worktree list` already knows about
 * under the target repo that this call does not own.
 */
export function setupIsolatedWorkspaces(options: IsolationOptions): WorktreeHandle[] {
  const nightShiftRoot = options.nightShiftRoot ?? process.cwd();
  const workRootAbs = resolve(nightShiftRoot, options.workRoot);
  mkdirSync(workRootAbs, { recursive: true });

  const worktreePaths: Record<WorkerRole, string> = {
    hunter: resolve(workRootAbs, "hunter"),
    fixer: resolve(workRootAbs, "fixer"),
  };
  for (const role of WORKER_ROLES) {
    assertWorktreeDestinationSafe(options, workRootAbs, worktreePaths[role]);
  }
  preflightWarnForeignWorktrees(options, Object.values(worktreePaths));

  return WORKER_ROLES.map((role) => {
    const worktreePath = worktreePaths[role];
    const workspaceOutcome = ensureRoleWorktree(options, role, worktreePath, workRootAbs, options.baseCommit);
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
      resetWorktree(worktreePath, options.clonePaths ?? []);
      checkoutDetached(worktreePath, options.baseCommit);
    }
    if (options.clonePaths && options.clonePaths.length > 0) {
      const clone = cloneTargetAssets({ targetRepoPath: options.targetRepoPath, worktreePath, clonePaths: options.clonePaths });
      options.events?.write({
        agent: "supervisor",
        task: null,
        type: "workspace_assets_cloned",
        detail: `role=${role} cloned=[${clone.cloned.join(", ")}] reused=[${clone.reused.join(", ")}] tracked=[${clone.tracked.join(", ")}]`,
      });
      for (const missing of clone.missing) {
        options.events?.write({
          agent: "supervisor",
          task: null,
          type: "workspace_asset_missing",
          detail: `role=${role} TARGET_CLONE_PATHS entry "${missing}" does not exist in ${options.targetRepoPath}; skipped`,
        });
      }
    }
    const appPath = join(worktreePath, options.appSubdir);
    const env = worktreeEnv(role, options);
    writeEnvTesting(appPath, env, options);
    materializeVendor(options.targetRepoPath, appPath, options.appSubdir, {
      ...(options.vendorPlatform !== undefined ? { platform: options.vendorPlatform } : {}),
      ...(options.runCp ? { runCp: options.runCp } : {}),
      ...(options.runComposer ? { runComposer: options.runComposer } : {}),
    });
    if (existsSync(join(appPath, "composer.json"))) {
      const check = verifyVendorIsolation(worktreePath, appPath, options.vendorCanaryClass);
      if (!check.ok) {
        const detail = `role=${role} worktree=${worktreePath} appPath=${appPath}: ${check.detail}`;
        options.events?.write({ agent: "supervisor", task: null, type: "vendor_isolation_check_failed", detail });
        throw new Error(`Vendor isolation check failed: ${detail}`);
      }
    }
    const phpunitConfigPath = writeNightShiftPhpunitConfig(appPath);
    options.adapter?.setup(appPath);
    return { role, path: worktreePath, appPath, env, phpunitConfigPath, workspaceOutcome };
  });
}
