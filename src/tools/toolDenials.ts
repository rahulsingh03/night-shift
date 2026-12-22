import type { EventLog } from "../events/EventLog.js";
import type { PathSandboxError } from "./pathSandbox.js";

const MAX_PATH_CHARS = 300;

export interface FileToolGuard {
  /** Repos no tool may reach, whatever else holds: the target checkout and PROTECTED_REPO_PATHS. */
  readonly deniedRoots?: readonly string[];
  readonly onDenied?: (tool: string, error: PathSandboxError) => void;
}

/** Logs every refused path as tool_denied: the path relative to the worktree, never absolute, never any content. */
export function logToolDenials(events: EventLog, agent: string, task: string): NonNullable<FileToolGuard["onDenied"]> {
  return (tool, error) => {
    const path = JSON.stringify(error.relativePath.slice(0, MAX_PATH_CHARS));
    events.write({ agent, task, type: "tool_denied", detail: `tool=${tool} reason=${error.reason} path=${path}` });
  };
}
