import { spawn } from "node:child_process";
import { workRoot } from "../workspace/workRoot.js";

export interface OpenResult {
  readonly ok: boolean;
  readonly message: string;
}

/** The slice of a child process the opener uses, so tests can pass a fake. */
export interface OpenerChild {
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "exit", listener: (code: number | null) => void): unknown;
  unref(): void;
}

export type SpawnLike = (command: string, args: readonly string[], options: { cwd: string; stdio: "ignore"; detached: boolean }) => OpenerChild;

/** How long to wait for the opener to report a failure; past this it is taken as launched. */
const OPEN_WAIT_MS = 5000;

/** The system's own "open this in the default app" command: macOS `open`, Windows `start`, else `xdg-open`. */
export function openerFor(platform: NodeJS.Platform, target: string): { command: string; args: string[] } {
  if (platform === "darwin") return { command: "open", args: [target] };
  // `start` is a cmd built-in; its first quoted argument is the window title, hence the empty one (Node quotes it as "").
  if (platform === "win32") return { command: "cmd", args: ["/c", "start", "", target] };
  return { command: "xdg-open", args: [target] };
}

export interface OpenOptions {
  readonly platform?: NodeJS.Platform;
  readonly spawn?: SpawnLike;
  readonly waitMs?: number;
}

/**
 * Opens `target` (a file:// URL) in the default browser. Never throws and never rejects: a missing
 * opener, a non-zero exit or any other error comes back as `{ ok: false }` for the caller to print.
 */
export function openInBrowser(target: string, options: OpenOptions = {}): Promise<OpenResult> {
  const { command, args } = openerFor(options.platform ?? process.platform, target);
  // Resolved through PATH by design: where `open`/`xdg-open` live varies by system. The argument is our own file URL.
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  const spawnImpl: SpawnLike = options.spawn ?? ((cmd, cmdArgs, spawnOptions) => spawn(cmd, cmdArgs, spawnOptions));
  return new Promise((resolve) => {
    let done = false;
    let child: OpenerChild | null = null;
    let timer: NodeJS.Timeout | null = null;
    const finish = (result: OpenResult): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      child?.unref();
      resolve(result);
    };
    try {
      // The opener needs no particular folder; it runs from the work root like every process Night Shift starts.
      child = spawnImpl(command, args, { cwd: workRoot(), stdio: "ignore", detached: true });
      child.once("error", (error) => finish({ ok: false, message: `could not run ${command} (${(error as NodeJS.ErrnoException).code ?? error.name})` }));
      child.once("exit", (code) => finish(code === 0 ? { ok: true, message: `Opened with ${command}.` } : { ok: false, message: `${command} exited with code ${code ?? "none"}` }));
      timer = setTimeout(() => finish({ ok: true, message: `Opened with ${command}.` }), options.waitMs ?? OPEN_WAIT_MS);
    } catch (error) {
      finish({ ok: false, message: `could not run ${command} (${error instanceof Error ? error.message : String(error)})` });
    }
  });
}
