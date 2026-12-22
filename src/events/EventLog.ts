import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { appendHumanLog, humanLogPath, isHumanEvent } from "./humanLog.js";

/** Every event written to the run log carries these fields; `detail` stays short (see M1 rules). */
export interface NightShiftEvent {
  readonly timestamp: string;
  readonly agent: string;
  readonly task: string | null;
  readonly type: string;
  readonly detail: string;
}

export type EventInput = Omit<NightShiftEvent, "timestamp">;

export interface EventLogOptions {
  /** Injectable clock, so heartbeat/timestamp tests do not depend on real time. */
  readonly clock?: () => Date;
  /** Heartbeat period in ms. Defaults to 60s, per the brief. */
  readonly heartbeatMs?: number;
  /** Also mirror the events worth a person's attention (see humanLog.ts) to this file. Set by forRun. */
  readonly humanLog?: { readonly path: string; readonly runId: string };
}

const DEFAULT_HEARTBEAT_MS = 60_000;

/**
 * Append-only JSONL event log for one run, at runs/<run-id>/events.jsonl. One line per event, each
 * a complete JSON object so a reader can tail the file and parse line by line without buffering the
 * whole run. A heartbeat event is written automatically every 60s while the log is open, so a dead
 * process is visible in the log even if it wrote nothing else.
 */
export class EventLog {
  private readonly path: string;
  private readonly clock: () => Date;
  private readonly heartbeatMs: number;
  private readonly agent: string;
  private readonly humanLog: EventLogOptions["humanLog"];
  private timer: NodeJS.Timeout | null = null;

  constructor(path: string, agent: string, options: EventLogOptions = {}) {
    this.path = path;
    this.agent = agent;
    this.clock = options.clock ?? (() => new Date());
    this.heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.humanLog = options.humanLog;
    mkdirSync(dirname(path), { recursive: true });
  }

  /** The standard location from the brief: <runsRoot>/<runId>/events.jsonl, runsRoot defaulting to "runs"; mirrors to <runsRoot>/night-shift.log. */
  static forRun(runId: string, agent: string, options: EventLogOptions & { runsRoot?: string } = {}): EventLog {
    const { runsRoot = "runs", ...rest } = options;
    return new EventLog(join(runsRoot, runId, "events.jsonl"), agent, { humanLog: { path: humanLogPath(runsRoot), runId }, ...rest });
  }

  /** Starts the 60s heartbeat timer. Call once per process; stop() must be called before exit. */
  startHeartbeat(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.write({ agent: this.agent, task: null, type: "heartbeat", detail: "alive" }), this.heartbeatMs);
    this.timer.unref(); // never keeps the process alive on its own
  }

  stopHeartbeat(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Appends one event as a single JSON line. Truncates an overlong detail to keep lines bounded. */
  write(event: EventInput): NightShiftEvent {
    const MAX_DETAIL_CHARS = 2_000;
    const detail =
      event.detail.length > MAX_DETAIL_CHARS
        ? `${event.detail.slice(0, MAX_DETAIL_CHARS)}… [truncated ${event.detail.length - MAX_DETAIL_CHARS} chars]`
        : event.detail;
    const full: NightShiftEvent = { timestamp: this.clock().toISOString(), ...event, detail };
    appendFileSync(this.path, `${JSON.stringify(full)}\n`, "utf8");
    if (this.humanLog && isHumanEvent(full)) appendHumanLog(this.humanLog.path, this.humanLog.runId, full);
    return full;
  }
}
