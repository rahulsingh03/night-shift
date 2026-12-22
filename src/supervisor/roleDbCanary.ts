import { join } from "node:path";
import { NIGHTSHIFT_PACKAGE_ROOT } from "../config/env.js";
import { spawnWithTimeout } from "../testrunner/spawnWithTimeout.js";
import { truncateOutput } from "../testrunner/outputTruncation.js";
import type { WorkerRole } from "./Supervisor.js";

export const ROLE_DB_CANARY_SCRIPT = join(NIGHTSHIFT_PACKAGE_ROOT, "php", "role-db-canary.php");
const MARKER = "NIGHTSHIFT_CANARY:";
const DEFAULT_TIMEOUT_MS = 60_000;

export interface RoleDbCanaryOptions {
  readonly role: WorkerRole;
  /** Absolute appPath of the role's worktree: the canary's cwd, exactly as a test run's. */
  readonly appPath: string;
  /** The role's exact test-runner child env (workspace/roleEnv.ts). */
  readonly childEnv: Readonly<Record<string, string>>;
  readonly expectedDatabase: string;
  readonly expectedRedisDb: number;
  /** Test injection points. */
  readonly phpBinary?: string;
  readonly scriptPath?: string;
  readonly timeoutMs?: number;
}

export interface RoleDbCanaryResult {
  readonly role: WorkerRole;
  readonly ok: boolean;
  readonly connectedDatabase?: string;
  readonly redisDb?: string;
  /** Never contains a password: the PHP side scrubs it and spawnWithTimeout redacts env secrets. */
  readonly detail: string;
}

interface CanaryPayload {
  ok?: boolean;
  connection?: string;
  resolved_database?: string;
  connected_database?: string;
  redis_db?: string;
  error?: string;
}

/**
 * Creates the role's database if missing (as the configured nightshift user) and reads back, from
 * inside the role's own worktree and with its exact child env, which database and Redis DB the app
 * really uses. Fails unless both the database the app resolves and the one the server reports are
 * `expectedDatabase` (nightshift_test_<role>) and the Redis DB is `expectedRedisDb`; the TypeScript
 * side re-checks the PHP script's answer rather than trusting its own ok flag.
 */
export async function runRoleDbCanary(options: RoleDbCanaryOptions): Promise<RoleDbCanaryResult> {
  const { role } = options;
  const { exitCode, output } = await spawnWithTimeout(
    options.phpBinary ?? "php",
    [options.scriptPath ?? ROLE_DB_CANARY_SCRIPT, options.appPath, options.expectedDatabase, String(options.expectedRedisDb)],
    { cwd: options.appPath, timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS, env: options.childEnv }
  );

  const markerLine = output.split("\n").find((line) => line.startsWith(MARKER));
  if (!markerLine) {
    return { role, ok: false, detail: `canary produced no result (exit ${exitCode}): ${truncateOutput(output.trim(), 800)}` };
  }
  let payload: CanaryPayload;
  try {
    payload = JSON.parse(markerLine.slice(MARKER.length)) as CanaryPayload;
  } catch {
    return { role, ok: false, detail: `canary result was not valid JSON (exit ${exitCode})` };
  }

  const observed = `connection=${payload.connection ?? "?"} resolvedDb=${payload.resolved_database ?? "?"} connectedDb=${payload.connected_database ?? "?"} redisDb=${payload.redis_db ?? "?"}`;
  const fields = {
    ...(payload.connected_database !== undefined ? { connectedDatabase: payload.connected_database } : {}),
    ...(payload.redis_db !== undefined ? { redisDb: payload.redis_db } : {}),
  };
  if (!payload.ok || exitCode !== 0) {
    const reason = payload.error ?? `canary exited ${exitCode}`;
    return { role, ok: false, ...fields, detail: `${reason} (${observed})` };
  }
  if (payload.resolved_database !== options.expectedDatabase || payload.connected_database !== options.expectedDatabase) {
    return { role, ok: false, ...fields, detail: `database is not ${options.expectedDatabase} (${observed})` };
  }
  if (payload.redis_db !== String(options.expectedRedisDb)) {
    return { role, ok: false, ...fields, detail: `Redis DB is not ${options.expectedRedisDb} (${observed})` };
  }
  return { role, ok: true, ...fields, detail: observed };
}
