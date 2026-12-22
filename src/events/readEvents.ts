import { existsSync, readFileSync } from "node:fs";
import type { NightShiftEvent } from "./EventLog.js";

/** A run's events so far. A line cut short by a kill -9 is skipped, never an error. */
export function readEventLines(path: string): NightShiftEvent[] {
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
