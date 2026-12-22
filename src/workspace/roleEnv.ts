import type { NightShiftConfig } from "../config/env.js";
import { worktreeEnv, type WorkerRole } from "./isolation.js";

export type RoleEnvConfig = Pick<
  NightShiftConfig,
  "dbHost" | "dbPort" | "redisHost" | "redisPort" | "dbUsername" | "dbPassword" | "dbPrefix" | "cachePrefix" | "redisPrefix" | "queuePrefix"
>;

/**
 * Inherited keys that must never reach a test run: any DB_* / REDIS_* value (Night Shift's own
 * .env, or the operator's shell, may carry the target's own drop_testing database or a root login)
 * and Night Shift's own credential settings, which the child receives only as DB_USERNAME /
 * DB_PASSWORD below.
 */
const STRIPPED_KEY_PATTERN = /^(DB_|REDIS_)/;
const STRIPPED_KEYS = new Set(["NIGHTSHIFT_DB_USERNAME", "NIGHTSHIFT_DB_PASSWORD", "CACHE_PREFIX"]);

/** The isolation values one role's test runs get, layered over the (stripped) inherited env. */
export function roleIsolationEnv(role: WorkerRole, config: RoleEnvConfig): Record<string, string> {
  const env = worktreeEnv(role, config);
  return {
    APP_ENV: "testing",
    DB_HOST: config.dbHost,
    DB_PORT: String(config.dbPort),
    DB_DATABASE: env.dbDatabase,
    ...(config.dbUsername !== undefined ? { DB_USERNAME: config.dbUsername } : {}),
    ...(config.dbPassword !== undefined ? { DB_PASSWORD: config.dbPassword } : {}),
    REDIS_HOST: config.redisHost,
    REDIS_PORT: String(config.redisPort),
    REDIS_DB: String(env.redisDb),
    REDIS_PREFIX: env.redisKeyPrefix,
    CACHE_PREFIX: env.cachePrefix,
    REDIS_QUEUE: env.queueName,
    DB_QUEUE: env.queueName,
  };
}

/**
 * The complete environment every test-runner child process for `role` is spawned with: the
 * inherited env minus every DB_* / REDIS_* key and Night Shift's own credential settings, plus
 * this role's isolation values. Laravel reads real env vars before .env.testing (its dotenv loading
 * never overwrites one), so these win over any file, and phpunit.nightshift.xml no longer pins
 * DB_DATABASE / REDIS_DB. Contains DB_PASSWORD when configured: hand it only to spawn, never log it.
 */
export function buildRoleChildEnv(
  role: WorkerRole,
  config: RoleEnvConfig,
  base: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || STRIPPED_KEY_PATTERN.test(key) || STRIPPED_KEYS.has(key)) continue;
    env[key] = value;
  }
  return { ...env, ...roleIsolationEnv(role, config) };
}
