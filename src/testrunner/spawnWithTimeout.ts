import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

export interface SpawnResult {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly output: string;
  /** Stdout only (redacted like the others): PHPUnit/Pest print configuration errors here, not to stderr. */
  readonly stdout: string;
  /** Stderr only, not combined with stdout (unlike `output`), for diagnostics that must not be polluted by stdout noise. */
  readonly stderr: string;
}

export interface SpawnWithTimeoutOptions {
  readonly cwd: string;
  readonly timeoutMs: number;
  /** Run `command` through a shell (sh -c), so a user-supplied command template can use pipes/flags freely. */
  readonly shell?: boolean;
  /**
   * The child's complete environment (not merged with process.env here: the caller builds it, see
   * workspace/roleEnv.ts). Values of keys that look secret (PASSWORD/SECRET/TOKEN) are redacted from
   * the captured output and stderr, so a test framework echoing them can never leak one into an
   * event or error message.
   */
  readonly env?: Readonly<Record<string, string>>;
}

const SECRET_KEY_PATTERN = /PASSWORD|SECRET|TOKEN/i;
export const REDACTED = "[redacted]";

/** Replaces every occurrence of a secret-looking env value in `text` with [redacted]. */
export function redactSecrets(text: string, env: Readonly<Record<string, string>> | undefined): string {
  if (!env) return text;
  let result = text;
  for (const [key, value] of Object.entries(env)) {
    if (SECRET_KEY_PATTERN.test(key) && value.length > 0) result = result.split(value).join(REDACTED);
  }
  return result;
}

/**
 * Runs one command with a hard timeout (SIGKILL on expiry, per the brief's "a timeout on every
 * external command" rule), collecting combined stdout+stderr. Shared by every test-framework
 * adapter so a timeout, a spawn failure, and output collection all behave identically regardless of
 * which stack's test runner is being driven.
 */
export function spawnWithTimeout(command: string, args: readonly string[], options: SpawnWithTimeoutOptions): Promise<SpawnResult> {
  // Never spawn with a relative cwd, or a relative binary *path* (a bare name like "git" or a
  // shell command template is fine: PATH/sh resolve those). Node resolves a relative binary path
  // against the child's cwd, so a relative cwd plus a cwd-joined relative binary doubles the path.
  // Refused as an exit -1 result, not a throw, so callers classify it as an infrastructure failure.
  const relativeBinary = !options.shell && command.includes("/") && !isAbsolute(command);
  if (!isAbsolute(options.cwd) || relativeBinary) {
    const message = `\n[spawn refused] relative path: cwd="${options.cwd}" command="${command}"; both must be absolute`;
    return Promise.resolve({ exitCode: -1, timedOut: false, output: message, stdout: "", stderr: message });
  }
  return new Promise((resolve) => {
    let output = "";
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const child = spawn(command, args, {
      cwd: options.cwd,
      ...(options.shell ? { shell: true } : {}),
      ...(options.env ? { env: { ...options.env } } : {}),
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    timer.unref();

    const settle = (result: SpawnResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ...result,
        output: redactSecrets(result.output, options.env),
        stdout: redactSecrets(result.stdout, options.env),
        stderr: redactSecrets(result.stderr, options.env),
      });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      output += text;
      stdout += text;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      output += text;
      stderr += text;
    });
    child.on("close", (code) => settle({ exitCode: code ?? -1, timedOut, output, stdout, stderr }));
    child.on("error", (error) =>
      settle({
        exitCode: -1,
        timedOut,
        output: `${output}\n[spawn error] ${error.message}`,
        stdout,
        stderr: `${stderr}\n[spawn error] ${error.message}`,
      })
    );
  });
}
