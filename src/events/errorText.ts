import type { NightShiftEvent } from "./EventLog.js";

export const MAX_ERROR_LINES = 5;

/** The first lines of an error (message plus the top of its stack trace), for an event's detail. */
export function firstLines(text: string, max: number = MAX_ERROR_LINES): string {
  const lines = text.split("\n");
  if (lines.length <= max) return text;
  return `${lines.slice(0, max).join("\n")}\n… [${lines.length - max} more lines]`;
}

/** Points at the event that already carries a failure's error text, so later events need not repeat it. */
export function errorTextIn(event: NightShiftEvent): string {
  return `error text in the ${event.type} event at ${event.timestamp}`;
}
