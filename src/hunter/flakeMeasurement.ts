/**
 * The only place a flake rate is ever produced: plain code over measured pass/fail counts (the
 * post-reset confirmation runs). A model -- real or the --fake-model stub -- never supplies one;
 * any rate in its text is stripped before it reaches the task notes or the report data.
 */

/** Notes line written by code; QueueStore.recordHypothesis keeps it when a hypothesis replaces the notes. */
export const MEASURED_PREFIX = "[measured]";

export interface FlakeMeasurement {
  readonly passed: number;
  readonly failed: number;
}

/** failed / (passed + failed), rounded to 3 decimals; 0 when nothing was measured. */
export function measuredFlakeRate(measurement: FlakeMeasurement): number {
  const total = measurement.passed + measurement.failed;
  if (total === 0) return 0;
  return Math.round((measurement.failed / total) * 1000) / 1000;
}

/** The code-written evidence line, e.g. "[measured] flakeRate=0.5 failed=2 of 4 runs after reset". */
export function measuredNotesLine(measurement: FlakeMeasurement, extra = ""): string {
  const total = measurement.passed + measurement.failed;
  const tail = extra ? `; ${extra}` : "";
  return `${MEASURED_PREFIX} flakeRate=${measuredFlakeRate(measurement)} failed=${measurement.failed} of ${total} runs after reset${tail}`;
}

// The rate phrase plus the number right after it ("flake rate ~85%", "failure rate: 0.9"), then any
// remaining bare percentage. The rest of the sentence (the actual hypothesis) is kept.
const REMOVED = "[rate removed]";
const RATE_PHRASE = /\b(?:flake|flaky|flakiness|failure|fail|fails)[ _-]?rate\b/gi;
const NUMBER_AFTER_REMOVED = /\[rate removed\][:=~ ]{0,3}\d{1,3}(?:\.\d{1,4})?%?/g;
const PERCENTAGE = /\b\d{1,3}(?:\.\d{1,4})? ?%/g;

/** Removes any rate or percentage a model wrote, so only the code-measured rate is ever recorded. */
export function stripModelRates(text: string): string {
  return text.replace(RATE_PHRASE, REMOVED).replace(NUMBER_AFTER_REMOVED, REMOVED).replace(PERCENTAGE, REMOVED);
}
