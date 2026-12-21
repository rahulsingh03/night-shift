/**
 * Central place that reads Night Shift's own configuration from process.env.
 * Nothing here hardcodes a model, a path or a budget: every value either comes from
 * an environment variable or a documented, named default.
 */

export interface NightShiftConfig {
  /** Provider-prefixed model id, e.g. "openai:gpt-4o-mini". Required outside --fake-model runs. */
  readonly omegaModel: string | undefined;
  /** Absolute path to the target repo (Drop is the first supported target) this run hunts and fixes flaky tests in. */
  readonly targetRepoPath: string;
  /**
   * Subdirectory of the target repo holding composer.json/phpunit.xml/tests (Drop: "backend").
   * A property of the target repo, not of Night Shift's own behavior, so it is named TARGET_*
   * like TARGET_REPO_PATH rather than NIGHTSHIFT_*. Git worktrees are still created at the target
   * repo's own root; only appPath (worktree root + this subdir) is where tests actually run.
   */
  readonly appSubdir: string;
  /**
   * Which TestFrameworkAdapter drives the target project's tests: "auto" (default) detects Pest
   * then pytest then, only if TARGET_TEST_COMMAND is set, the generic command adapter; "pest",
   * "pytest", and "generic" each force one. See src/adapters/selectAdapter.ts.
   */
  readonly targetAdapter: "auto" | "pest" | "pytest" | "generic";
  /** Required for TARGET_ADAPTER=generic: the shell command template that runs the target's tests. */
  readonly targetTestCommand: string | undefined;
  /** Optional for TARGET_ADAPTER=generic: where that command writes JUnit XML; see GenericCommandAdapter. */
  readonly targetJunitPath: string | undefined;
  /** How many hours one run is allowed to work before stopping gracefully. */
  readonly runHours: number;
  /** Hard USD spend cap for the whole run. */
  readonly maxUsd: number;
  /** Prefix for a per-worktree test database name. */
  readonly dbPrefix: string;
  /** Prefix for a per-worktree cache store name/namespace. */
  readonly cachePrefix: string;
  /** Prefix for per-worktree Redis keys. */
  readonly redisPrefix: string;
  /** Prefix for a per-worktree queue connection/name. */
  readonly queuePrefix: string;
  /** Host Night Shift's own test runs use to reach the target's MySQL (outside its Docker network). Unused by non-Laravel adapters. */
  readonly dbHost: string;
  readonly dbPort: number;
  /** Host Night Shift's own test runs use to reach the target's Redis. Unused by non-Laravel adapters. */
  readonly redisHost: string;
  readonly redisPort: number;
  /** Path to the SQLite file backing the QueueStore. */
  readonly queueDbPath: string;
  /** Directory holding runs/<run-id>/events.jsonl. */
  readonly runsRoot: string;
  /** Directory holding .work/hunter and .work/fixer. */
  readonly workRoot: string;
  /** True when the run must make no real model calls and spend nothing. */
  readonly fakeModel: boolean;
  /**
   * Per-task token cap, enforced before each model call fires (Omega's own OmegaSpendBudgetLedger,
   * fail-closed), satisfying the brief's "per-task caps on tokens and time" rule for tokens; the
   * time half is each tool/test-runner call's own timeoutMs.
   */
  readonly maxTokensPerTask: number;
}

const DEFAULT_RUN_HOURS = 6;
const DEFAULT_MAX_USD = 5;
const DEFAULT_DB_PREFIX = "nightshift_test_";
const DEFAULT_CACHE_PREFIX = "nightshift_cache_";
const DEFAULT_REDIS_PREFIX = "nightshift:";
const DEFAULT_QUEUE_PREFIX = "nightshift_queue_";
const DEFAULT_QUEUE_DB_PATH = ".omega-state/nightshift.sqlite";
const DEFAULT_APP_SUBDIR = "backend";
const DEFAULT_DB_HOST = "127.0.0.1";
const DEFAULT_DB_PORT = 3306;
const DEFAULT_REDIS_HOST = "127.0.0.1";
const DEFAULT_REDIS_PORT = 6379;
const DEFAULT_RUNS_ROOT = "runs";
const DEFAULT_WORK_ROOT = ".work";
const DEFAULT_MAX_TOKENS_PER_TASK = 200_000;
const DEFAULT_TARGET_ADAPTER = "auto";
const VALID_TARGET_ADAPTERS = ["auto", "pest", "pytest", "generic"] as const;
type TargetAdapterSetting = (typeof VALID_TARGET_ADAPTERS)[number];

export class NightShiftConfigError extends Error {}

function readTargetAdapter(env: NodeJS.ProcessEnv): TargetAdapterSetting {
  const raw = env.TARGET_ADAPTER?.trim();
  if (!raw) return DEFAULT_TARGET_ADAPTER;
  if (!(VALID_TARGET_ADAPTERS as readonly string[]).includes(raw)) {
    throw new NightShiftConfigError(
      `TARGET_ADAPTER must be one of ${VALID_TARGET_ADAPTERS.join(", ")}; got ${JSON.stringify(raw)}.`
    );
  }
  return raw as TargetAdapterSetting;
}

function readRequired(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === "") {
    throw new NightShiftConfigError(`${name} is required but was not set.`);
  }
  return value;
}

function readPositiveNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new NightShiftConfigError(`${name} must be a positive number; got ${JSON.stringify(raw)}.`);
  }
  return parsed;
}

function readFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = env[name];
  return raw === "1" || raw === "true";
}

/**
 * Load Night Shift's configuration from the given environment (defaults to process.env).
 * Throws NightShiftConfigError with a specific field name on a missing or invalid value.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): NightShiftConfig {
  const fakeModel = readFlag(env, "NIGHTSHIFT_FAKE_MODEL");
  const omegaModel = env.OMEGA_MODEL?.trim() || undefined;
  if (!fakeModel && !omegaModel) {
    throw new NightShiftConfigError(
      "OMEGA_MODEL is required unless NIGHTSHIFT_FAKE_MODEL=1 (fake-model mode)."
    );
  }

  return {
    omegaModel,
    targetRepoPath: readRequired(env, "TARGET_REPO_PATH"),
    appSubdir: env.TARGET_APP_SUBDIR?.trim() || DEFAULT_APP_SUBDIR,
    targetAdapter: readTargetAdapter(env),
    targetTestCommand: env.TARGET_TEST_COMMAND?.trim() || undefined,
    targetJunitPath: env.TARGET_JUNIT_PATH?.trim() || undefined,
    runHours: readPositiveNumber(env, "RUN_HOURS", DEFAULT_RUN_HOURS),
    maxUsd: readPositiveNumber(env, "MAX_USD", DEFAULT_MAX_USD),
    dbPrefix: env.NIGHTSHIFT_DB_PREFIX?.trim() || DEFAULT_DB_PREFIX,
    cachePrefix: env.NIGHTSHIFT_CACHE_PREFIX?.trim() || DEFAULT_CACHE_PREFIX,
    redisPrefix: env.NIGHTSHIFT_REDIS_PREFIX?.trim() || DEFAULT_REDIS_PREFIX,
    queuePrefix: env.NIGHTSHIFT_QUEUE_PREFIX?.trim() || DEFAULT_QUEUE_PREFIX,
    dbHost: env.NIGHTSHIFT_DB_HOST?.trim() || DEFAULT_DB_HOST,
    dbPort: readPositiveNumber(env, "NIGHTSHIFT_DB_PORT", DEFAULT_DB_PORT),
    redisHost: env.NIGHTSHIFT_REDIS_HOST?.trim() || DEFAULT_REDIS_HOST,
    redisPort: readPositiveNumber(env, "NIGHTSHIFT_REDIS_PORT", DEFAULT_REDIS_PORT),
    queueDbPath: env.NIGHTSHIFT_QUEUE_DB_PATH?.trim() || DEFAULT_QUEUE_DB_PATH,
    runsRoot: env.NIGHTSHIFT_RUNS_ROOT?.trim() || DEFAULT_RUNS_ROOT,
    workRoot: env.NIGHTSHIFT_WORK_ROOT?.trim() || DEFAULT_WORK_ROOT,
    fakeModel,
    maxTokensPerTask: readPositiveNumber(env, "NIGHTSHIFT_MAX_TOKENS_PER_TASK", DEFAULT_MAX_TOKENS_PER_TASK),
  };
}
