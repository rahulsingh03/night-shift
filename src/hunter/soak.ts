import { existsSync, readFileSync } from "node:fs";
import type { EventInput, EventLog, NightShiftEvent } from "../events/EventLog.js";
import { appendHumanLog } from "../events/humanLog.js";
import type { QueueStore } from "../queue/QueueStore.js";
import type { HunterTallyStore } from "./HunterTallyStore.js";

/** Consecutive rounds with no task changing state (and none waiting for the Fixer) before soaking. */
export const DEFAULT_SOAK_QUIET_ROUNDS = 10;
export const DEFAULT_SOAK_STATUS_INTERVAL_MS = 15 * 60_000;
/** How often the timer looks at whether a status is due, so a long round cannot delay one much. */
const TICK_MS = 15_000;
const MS_PER_MINUTE = 60_000;

/** Events that mean something was learned about a test. */
const FINDING_TYPES: ReadonlySet<string> = new Set(["flake_classified", "marked_broken", "regression_detected"]);

export interface SoakMonitorOptions {
  readonly queue: QueueStore;
  readonly tallies: HunterTallyStore;
  readonly events: EventLog;
  /** The run's events.jsonl: the status is counted from it, so it spans worker restarts and resumes. */
  readonly eventsPath: string;
  readonly logPath: string;
  readonly runId: string;
  readonly quietRounds?: number;
  readonly statusIntervalMs?: number;
  readonly clock?: () => number;
}

/** A line cut short by a kill -9 is skipped rather than ending every later status. */
function readEventLines(path: string): NightShiftEvent[] {
  if (!existsSync(path)) return [];
  const events: NightShiftEvent[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.length === 0) continue;
    try {
      events.push(JSON.parse(line) as NightShiftEvent);
    } catch {
      // incomplete line
    }
  }
  return events;
}

/**
 * Tracks whether the queue has gone quiet, and while it has (the soak phase) reports every 15
 * minutes what the rounds have found, or that they found nothing. It runs no tests and changes no
 * work: the Hunter's ordinary cycles, each with a new seed, are the soak.
 */
export class SoakMonitor {
  private soaking = false;
  private quietRounds = 0;
  private lastStatusAt = 0;
  private settledStates: string;
  private timer: NodeJS.Timeout | null = null;
  private readonly clock: () => number;

  constructor(private readonly options: SoakMonitorOptions) {
    this.clock = options.clock ?? Date.now;
    this.settledStates = this.readStates().signature;
  }

  get isSoaking(): boolean {
    return this.soaking;
  }

  /** Call after every completed Hunter cycle. */
  cycleFinished(): void {
    const { signature, openWork } = this.readStates();
    const changed = signature !== this.settledStates;
    this.settledStates = signature;

    if (openWork > 0) {
      this.quietRounds = 0;
      if (this.soaking) {
        this.soaking = false;
        this.record({ agent: "hunter", task: null, type: "soak_ended", detail: `${openWork} task(s) waiting for or held by the Fixer` });
      }
      return;
    }
    this.quietRounds = changed ? 0 : this.quietRounds + 1;
    const needed = this.options.quietRounds ?? DEFAULT_SOAK_QUIET_ROUNDS;
    if (!this.soaking && this.quietRounds >= needed) {
      this.soaking = true;
      this.lastStatusAt = this.clock();
      this.record({ agent: "hunter", task: null, type: "soak_started", detail: `queue quiet for ${this.quietRounds} rounds; still running rounds with fresh seeds` });
    }
    this.tick();
  }

  /** Writes a status when one is due. Never throws: it also runs from a timer, where a throw would kill the worker. */
  tick(): void {
    const now = this.clock();
    if (!this.soaking || now - this.lastStatusAt < (this.options.statusIntervalMs ?? DEFAULT_SOAK_STATUS_INTERVAL_MS)) return;
    const since = this.lastStatusAt;
    this.lastStatusAt = now;
    try {
      this.record({ agent: "hunter", task: null, type: "soak_status", detail: this.statusDetail(since, now) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.events.write({ agent: "hunter", task: null, type: "cycle_error", detail: `stage=soak_status ${message}` });
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private readStates(): { signature: string; openWork: number } {
    const past = this.options.queue.listAll().filter((task) => task.state !== "candidate");
    return {
      signature: past.map((task) => `${task.id}:${task.state}`).join(","),
      openWork: past.filter((task) => task.state === "confirmed_flaky" || task.state === "fixing").length,
    };
  }

  private statusDetail(sinceMs: number, nowMs: number): string {
    const events = readEventLines(this.options.eventsPath);
    const rounds = events.filter((e) => e.type === "round_finished" && e.detail.includes("mode=full_suite"));
    const seeds = new Set(rounds.map((e) => /\bseed=(\d+)/.exec(e.detail)?.[1]));
    const findings = events.filter((e) => FINDING_TYPES.has(e.type));
    const fresh = findings.filter((e) => Date.parse(e.timestamp) > sinceMs);
    const flaky = new Set(events.filter((e) => e.type === "flake_classified" && e.detail.includes("verdict=flaky")).map((e) => e.task));

    const tasks = this.options.queue.listAll();
    const count = (state: string): number => tasks.filter((task) => task.state === state).length;
    const candidates = new Set(tasks.filter((task) => task.state === "candidate").map((task) => task.testId));
    const withFailures = this.options.tallies.listAll().filter((tally) => tally.failed > 0 && candidates.has(tally.testId)).length;

    const minutes = (ms: number): number => Math.round(ms / MS_PER_MINUTE);
    const last = findings.at(-1);
    const sinceLast = last ? `${minutes(nowMs - Date.parse(last.timestamp))}m` : "no finding this run";
    const windowMinutes = minutes(nowMs - sinceMs);
    const verdict = fresh.length === 0 ? `nothing new found in the last ${windowMinutes} min` : `${fresh.length} new finding(s) in the last ${windowMinutes} min`;
    return (
      `rounds=${rounds.length} distinctSeeds=${seeds.size} candidates=${candidates.size} candidatesWithFailures=${withFailures} ` +
      `confirmedFlaky=${flaky.size} fixed=${count("fixed")} needs_human=${count("needs_human")} sinceLastFinding=${sinceLast}: ${verdict}`
    );
  }

  private record(event: EventInput): void {
    appendHumanLog(this.options.logPath, this.options.runId, this.options.events.write(event));
  }
}
