import { existsSync, readFileSync } from "node:fs";
import type { EventLog, NightShiftEvent } from "../events/EventLog.js";
import type { QueueStore } from "../queue/QueueStore.js";
import type { HunterTallyStore } from "./HunterTallyStore.js";

/** Consecutive rounds with no task changing state (and none waiting for the Fixer) before soaking. */
export const DEFAULT_SOAK_QUIET_ROUNDS = 10;
export const DEFAULT_STATUS_INTERVAL_MS = 15 * 60_000;
/** How often the timer looks at whether a status is due, so a long round cannot delay one much. */
const TICK_MS = 15_000;
const MS_PER_MINUTE = 60_000;

/** Events that mean something was learned about a test. */
const FINDING_TYPES: ReadonlySet<string> = new Set(["flake_classified", "marked_broken", "regression_detected"]);
/** Events a status window starts at: the previous status, or the start of this session. */
const WINDOW_START_TYPES: ReadonlySet<string> = new Set(["status", "run_started", "run_resumed"]);

export interface SoakMonitorOptions {
  readonly queue: QueueStore;
  readonly tallies: HunterTallyStore;
  readonly events: EventLog;
  /** The run's events.jsonl: the status is counted from it, so it spans worker restarts and resumes. */
  readonly eventsPath: string;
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
 * Every 15 minutes, all run long, writes one `status` event summing up the rounds and what they
 * found, or that they found nothing. Also tracks whether the queue has gone quiet (the soak phase).
 * It runs no tests and changes no work: the Hunter's ordinary cycles, each with a new seed, are the soak.
 */
export class SoakMonitor {
  private soaking = false;
  private quietRounds = 0;
  private lastStatusAt: number;
  private settledStates: string;
  private timer: NodeJS.Timeout | null = null;
  private readonly clock: () => number;

  constructor(private readonly options: SoakMonitorOptions) {
    this.clock = options.clock ?? Date.now;
    this.settledStates = this.readStates().signature;
    // Carried over a worker restart, so a Hunter that keeps crashing cannot keep putting the status off.
    const windowStart = readEventLines(options.eventsPath).findLast((e) => WINDOW_START_TYPES.has(e.type));
    this.lastStatusAt = windowStart ? Date.parse(windowStart.timestamp) : this.clock();
  }

  get isSoaking(): boolean {
    return this.soaking;
  }

  /** Call after every completed Hunter cycle. */
  cycleFinished(): void {
    this.updatePhase();
    this.tick();
  }

  private updatePhase(): void {
    const { signature, openWork } = this.readStates();
    const changed = signature !== this.settledStates;
    this.settledStates = signature;

    if (openWork > 0) {
      this.quietRounds = 0;
      if (this.soaking) {
        this.soaking = false;
        this.options.events.write({ agent: "hunter", task: null, type: "soak_ended", detail: `${openWork} task(s) waiting for or held by the Fixer` });
      }
      return;
    }
    this.quietRounds = changed ? 0 : this.quietRounds + 1;
    const needed = this.options.quietRounds ?? DEFAULT_SOAK_QUIET_ROUNDS;
    if (!this.soaking && this.quietRounds >= needed) {
      this.soaking = true;
      this.options.events.write({ agent: "hunter", task: null, type: "soak_started", detail: `queue quiet for ${this.quietRounds} rounds; still running rounds with fresh seeds` });
    }
  }

  /** Writes a status when one is due. Never throws: it also runs from a timer, where a throw would kill the worker. */
  tick(): void {
    const now = this.clock();
    if (now - this.lastStatusAt < (this.options.statusIntervalMs ?? DEFAULT_STATUS_INTERVAL_MS)) return;
    const since = this.lastStatusAt;
    this.lastStatusAt = now;
    try {
      this.options.events.write({ agent: "hunter", task: null, type: "status", detail: this.statusDetail(since, now) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.events.write({ agent: "hunter", task: null, type: "cycle_error", detail: `stage=status ${message}` });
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
    const inWindow = events.filter((e) => Date.parse(e.timestamp) > sinceMs);
    const newOf = (type: string): number => inWindow.filter((e) => e.type === type).length;
    const fullSuite = events.filter((e) => e.type === "round_finished" && e.detail.includes("mode=full_suite"));
    const seeds = new Set(fullSuite.map((e) => /\bseed=(\d+)/.exec(e.detail)?.[1]));
    const newFindings = inWindow.filter((e) => FINDING_TYPES.has(e.type)).length;
    const flaky = new Set(events.filter((e) => e.type === "flake_classified" && e.detail.includes("verdict=flaky")).map((e) => e.task));

    const tasks = this.options.queue.listAll();
    const count = (state: string): number => tasks.filter((task) => task.state === state).length;
    const candidates = new Set(tasks.filter((task) => task.state === "candidate").map((task) => task.testId));
    const withFailures = this.options.tallies.listAll().filter((tally) => tally.failed > 0 && candidates.has(tally.testId)).length;

    const minutes = (ms: number): number => Math.round(ms / MS_PER_MINUTE);
    const last = events.findLast((e) => FINDING_TYPES.has(e.type));
    const sinceLast = last ? `${minutes(nowMs - Date.parse(last.timestamp))}m` : "no finding this run";
    const nothingNew = newFindings === 0 ? " (nothing new found)" : "";
    return (
      `phase=${this.soaking ? "soak" : "hunting"} last ${minutes(nowMs - sinceMs)}m: rounds=${newOf("round_finished")} cycles=${newOf("cycle_finished")} ` +
      `newFindings=${newFindings} sinceLastFinding=${sinceLast}${nothingNew}; whole run: fullSuiteRounds=${fullSuite.length} distinctSeeds=${seeds.size} ` +
      `candidates=${candidates.size} candidatesWithFailures=${withFailures} confirmedFlaky=${flaky.size} fixed=${count("fixed")} needs_human=${count("needs_human")}`
    );
  }
}
