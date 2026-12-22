import type { VerifierResult } from "./Verifier.js";

/** How many ignored names an event lists; the count before them is always the full number. */
export const MAX_LOGGED_IGNORED = 5;

/**
 * The verified event's field: the count, then at most {@link MAX_LOGGED_IGNORED} names as a JSON list
 * (test names contain commas and brackets), e.g. `ignoredFlaky=7 ["A::a","B::b",...]`.
 */
export function ignoredFlakyField(names: readonly string[]): string {
  return `ignoredFlaky=${names.length} ${JSON.stringify(names.slice(0, MAX_LOGGED_IGNORED))}`;
}

/** The target's own full-suite results: `targetPassed=2/10 targetRuns=[passed,failed]`. */
export function targetField(verdict: Pick<VerifierResult, "targetPasses" | "targetResults" | "targetRetries">): string {
  const results = verdict.targetResults ?? [];
  const retries = verdict.targetRetries ? ` targetRetries=${verdict.targetRetries}` : "";
  return `targetPassed=${verdict.targetPasses ?? 0}/${results.length} targetRuns=[${results.join(",")}]${retries}`;
}

/** Reads the names back from an event's detail (also the older `ignoredFlaky=[...]` form); one cut short by the event size limit is dropped. */
export function parseIgnoredFlaky(detail: string): string[] {
  const field = /ignoredFlaky=(?:\d+ )?\[/.exec(detail);
  if (!field) return [];
  const names: string[] = [];
  const jsonString = /"(?:[^"\\]|\\.)*"/y;
  jsonString.lastIndex = field.index + field[0].length;
  for (let match = jsonString.exec(detail); match; match = jsonString.exec(detail)) {
    names.push(JSON.parse(match[0]) as string);
    if (detail[jsonString.lastIndex] !== ",") break;
    jsonString.lastIndex += 1;
  }
  return names;
}
