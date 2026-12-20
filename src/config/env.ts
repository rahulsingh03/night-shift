/**
 * Central place that reads Night Shift's own configuration from process.env.
 * Nothing here hardcodes a model, a path or a budget: every value either comes from
 * an environment variable or a documented, named default.
 */

export interface NightShiftConfig {
  /** Provider-prefixed model id, e.g. "openai:gpt-4o-mini". Required outside --fake-model runs. */
  readonly omegaModel: string | undefined;
  /** Absolute path to the target Laravel repo (Drop) this run hunts and fixes flaky tests in. */
  readonly targetRepoPath: string;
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
  /** Path to the SQLite file backing the QueueStore. */
  readonly queueDbPath: string;
  /** True when the run must make no real model calls and spend nothing. */
  readonly fakeModel: boolean;
}

const DEFAULT_RUN_HOURS = 6;
const DEFAULT_MAX_USD = 5;
const DEFAULT_DB_PREFIX = "nightshift_test_";
const DEFAULT_CACHE_PREFIX = "nightshift_cache_";
const DEFAULT_REDIS_PREFIX = "nightshift:";
const DEFAULT_QUEUE_PREFIX = "nightshift_queue_";
const DEFAULT_QUEUE_DB_PATH = ".omega-state/nightshift.sqlite";

export class NightShiftConfigError extends Error {}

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
    runHours: readPositiveNumber(env, "RUN_HOURS", DEFAULT_RUN_HOURS),
    maxUsd: readPositiveNumber(env, "MAX_USD", DEFAULT_MAX_USD),
    dbPrefix: env.NIGHTSHIFT_DB_PREFIX?.trim() || DEFAULT_DB_PREFIX,
    cachePrefix: env.NIGHTSHIFT_CACHE_PREFIX?.trim() || DEFAULT_CACHE_PREFIX,
    redisPrefix: env.NIGHTSHIFT_REDIS_PREFIX?.trim() || DEFAULT_REDIS_PREFIX,
    queuePrefix: env.NIGHTSHIFT_QUEUE_PREFIX?.trim() || DEFAULT_QUEUE_PREFIX,
    queueDbPath: env.NIGHTSHIFT_QUEUE_DB_PATH?.trim() || DEFAULT_QUEUE_DB_PATH,
    fakeModel,
  };
}
