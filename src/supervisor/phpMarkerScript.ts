import { spawnWithTimeout } from "../testrunner/spawnWithTimeout.js";
import { truncateOutput } from "../testrunner/outputTruncation.js";

export interface PhpMarkerScriptOptions {
  readonly script: string;
  readonly args: readonly string[];
  /** Absolute appPath of the role's worktree, exactly as a test run's cwd. */
  readonly cwd: string;
  /** The role's exact test-runner child env; secret values are redacted from captured output. */
  readonly env: Readonly<Record<string, string>>;
  /** The script prints one line "<marker><json>". */
  readonly marker: string;
  readonly timeoutMs: number;
  readonly phpBinary?: string;
}

export type PhpMarkerScriptResult<T> =
  | { readonly parsed: true; readonly exitCode: number; readonly payload: T }
  | { readonly parsed: false; readonly exitCode: number; readonly detail: string };

/** Runs one of Night Shift's php/ helper scripts and parses its single "<marker><json>" result line. */
export async function runPhpMarkerScript<T>(options: PhpMarkerScriptOptions): Promise<PhpMarkerScriptResult<T>> {
  const { exitCode, output } = await spawnWithTimeout(options.phpBinary ?? "php", [options.script, ...options.args], {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    env: options.env,
  });
  const markerLine = output.split("\n").find((line) => line.startsWith(options.marker));
  if (!markerLine) {
    return { parsed: false, exitCode, detail: `no result (exit ${exitCode}): ${truncateOutput(output.trim(), 800)}` };
  }
  try {
    return { parsed: true, exitCode, payload: JSON.parse(markerLine.slice(options.marker.length)) as T };
  } catch {
    return { parsed: false, exitCode, detail: `result was not valid JSON (exit ${exitCode})` };
  }
}
