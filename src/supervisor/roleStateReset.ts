import { join } from "node:path";
import { NIGHTSHIFT_PACKAGE_ROOT } from "../config/env.js";
import { runPhpMarkerScript } from "./phpMarkerScript.js";

export const ROLE_STATE_RESET_SCRIPT = join(NIGHTSHIFT_PACKAGE_ROOT, "php", "role-state-reset.php");
const MARKER = "NIGHTSHIFT_RESET:";
/** migrate:fresh on a real schema can take a while; bounded like every external command. */
const DEFAULT_TIMEOUT_MS = 120_000;

export interface RoleStateResetOptions {
  readonly appPath: string;
  readonly childEnv: Readonly<Record<string, string>>;
  readonly expectedDatabase: string;
  readonly expectedRedisDb: number;
  /** Test injection points. */
  readonly phpBinary?: string;
  readonly scriptPath?: string;
  readonly timeoutMs?: number;
}

export interface RoleStateResetResult {
  readonly ok: boolean;
  /** Never contains a password: the PHP side scrubs it and spawnWithTimeout redacts env secrets. */
  readonly detail: string;
}

interface ResetPayload {
  ok?: boolean;
  resolved_database?: string;
  redis_db?: string;
  migrated?: boolean;
  flushed?: boolean;
  error?: string;
}

/**
 * Resets one role's state the way the target's tests expect a clean start: `migrate:fresh` on the
 * role's own database and FLUSHDB on its own Redis DB, run inside the worktree with the role's exact
 * child env. The PHP script refuses to touch anything unless the app resolves exactly
 * `expectedDatabase` / `expectedRedisDb`; this side re-checks the reported targets too.
 */
export async function resetRoleState(options: RoleStateResetOptions): Promise<RoleStateResetResult> {
  const run = await runPhpMarkerScript<ResetPayload>({
    script: options.scriptPath ?? ROLE_STATE_RESET_SCRIPT,
    args: [options.appPath, options.expectedDatabase, String(options.expectedRedisDb)],
    cwd: options.appPath,
    env: options.childEnv,
    marker: MARKER,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    ...(options.phpBinary ? { phpBinary: options.phpBinary } : {}),
  });
  if (!run.parsed) return { ok: false, detail: `state reset ${run.detail}` };
  const { exitCode, payload } = run;
  const observed = `db=${payload.resolved_database ?? "?"} redisDb=${payload.redis_db ?? "?"} migrated=${payload.migrated === true} flushed=${payload.flushed === true}`;
  if (!payload.ok || exitCode !== 0) {
    const reason = payload.error ?? `state reset exited ${exitCode}`;
    return { ok: false, detail: `${reason} (${observed})` };
  }
  if (payload.resolved_database !== options.expectedDatabase || payload.redis_db !== String(options.expectedRedisDb)) {
    return { ok: false, detail: `reset ran against unexpected targets (${observed})` };
  }
  return { ok: true, detail: observed };
}
