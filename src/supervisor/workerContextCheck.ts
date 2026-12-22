import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { TestFrameworkAdapter } from "../adapters/types.js";
import { loadConfig } from "../config/env.js";
import type { WorkerRole } from "./Supervisor.js";
import { selectConfiguredAdapter } from "./buildContexts.js";
import { runPathsFor } from "./paths.js";

export interface WorkerContextCheckResult {
  readonly role: WorkerRole;
  readonly ok: boolean;
  /** The appPath the worker itself will use as its test cwd. */
  readonly workerAppPath: string;
  readonly detail: string;
}

export interface WorkerContextCheckOptions {
  /** The exact environment each worker process is spawned with. */
  readonly childEnv: NodeJS.ProcessEnv;
  readonly runId: string;
  /** Where setupIsolatedWorkspaces actually put each role's app directory. */
  readonly expectedAppPaths: Readonly<Record<WorkerRole, string>>;
  /** Night Shift root to resolve relative settings against; defaults to loadConfig's own default. */
  readonly nightShiftRoot?: string;
  /** Test injection point; defaults to the adapter the worker itself would select. */
  readonly adapter?: TestFrameworkAdapter;
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The startup smoke test, run in the worker's own context rather than the supervisor's: it rebuilds
 * config from the env the worker will receive (loadConfig), derives the worker's paths the same way
 * the worker does (runPathsFor via the same config), selects the same adapter, then checks that the
 * worker's cwd is absolute, is the very directory setupIsolatedWorkspaces prepared, and that the
 * framework runs there (`pest --version`). The old check used the supervisor's own absolute
 * handle.appPath, so it passed while the worker's relative path pointed nowhere.
 */
export async function checkWorkerContexts(options: WorkerContextCheckOptions): Promise<WorkerContextCheckResult[]> {
  const workerConfig =
    options.nightShiftRoot === undefined ? loadConfig(options.childEnv) : loadConfig(options.childEnv, options.nightShiftRoot);
  const paths = runPathsFor(workerConfig, options.runId);
  const adapter = options.adapter ?? selectConfiguredAdapter(workerConfig);
  const workerAppPaths: Record<WorkerRole, string> = { hunter: paths.hunterAppPath, fixer: paths.fixerAppPath };

  const results: WorkerContextCheckResult[] = [];
  for (const role of ["hunter", "fixer"] as const) {
    const workerAppPath = workerAppPaths[role];
    const expected = options.expectedAppPaths[role];
    if (!isAbsolute(workerAppPath)) {
      results.push({ role, ok: false, workerAppPath, detail: `worker cwd "${workerAppPath}" is relative; it must be absolute.` });
      continue;
    }
    if (realOrResolved(workerAppPath) !== realOrResolved(expected)) {
      results.push({
        role,
        ok: false,
        workerAppPath,
        detail: `worker cwd "${workerAppPath}" is not the prepared workspace "${expected}".`,
      });
      continue;
    }
    const check = await adapter.checkAvailable(workerAppPath);
    results.push({ role, ok: check.ok, workerAppPath, detail: check.detail });
  }
  return results;
}
