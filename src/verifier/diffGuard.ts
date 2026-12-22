import { PEST_CHEAT_PATTERNS } from "../adapters/PestAdapter.js";
import type { CheatPatterns } from "../adapters/types.js";

export type DiffGuardRejection =
  | "test_removed"
  | "test_skipped"
  | "assertions_removed"
  | "sleep_or_retry_added";

export interface DiffGuardResult {
  readonly ok: boolean;
  readonly rejection?: DiffGuardRejection;
  readonly detail?: string;
  /** False when the test was not found in the file before the edit, so nothing could be compared. */
  readonly checked?: boolean;
}

function countMatches(text: string, pattern: RegExp): number {
  return text.match(new RegExp(pattern, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`))?.length ?? 0;
}

/**
 * Plain-code guard the Verifier runs on a candidate fix before trusting its green test run, per
 * the brief: reject a diff that only skips or deletes the test, removes assertions, or adds
 * sleeps/retries to make a flaky test "pass" by hiding it rather than fixing it. `patterns` comes
 * from the target project's TestFrameworkAdapter (defaulting to Pest's own syntax, Drop's own
 * stack, so every call site and test that predates adapters keeps its exact prior behavior).
 * Limits: this is a textual heuristic over one named test's body, not a real parser for any
 * language — a fix that restructures the test heavily (renaming it, splitting it into a dataset)
 * can evade or false-positive here, which is why the brief's 50x + 10x pass requirement is the
 * primary gate and this is a second check.
 */
export function checkDiffGuard(
  beforeSource: string,
  afterSource: string,
  testName: string,
  patterns: CheatPatterns = PEST_CHEAT_PATTERNS
): DiffGuardResult {
  const { extractTestBody, skipPattern: SKIP_PATTERN, assertionPattern: ASSERTION_PATTERN, sleepOrRetryPattern: SLEEP_OR_RETRY_PATTERN } =
    patterns;
  const beforeBody = extractTestBody(beforeSource, testName);
  const afterBody = extractTestBody(afterSource, testName);

  if (beforeBody && !afterBody) {
    return { ok: false, rejection: "test_removed", detail: `"${testName}" no longer appears in the file.` };
  }
  if (!afterBody) {
    // Never found, before or after: nothing to compare. Reported, so a verdict says the guard did not check.
    return { ok: true, checked: false };
  }
  if (SKIP_PATTERN.test(afterBody) && !(beforeBody && SKIP_PATTERN.test(beforeBody))) {
    return { ok: false, rejection: "test_skipped", detail: `"${testName}" is now skipped (skip()/todo()/markTestSkipped/markTestIncomplete).` };
  }

  if (beforeBody) {
    const beforeAssertions = countMatches(beforeBody, ASSERTION_PATTERN);
    const afterAssertions = countMatches(afterBody, ASSERTION_PATTERN);
    if (afterAssertions < beforeAssertions) {
      return {
        ok: false,
        rejection: "assertions_removed",
        detail: `assertions dropped from ${beforeAssertions} to ${afterAssertions}.`,
      };
    }

    const beforeSleeps = countMatches(beforeBody, SLEEP_OR_RETRY_PATTERN);
    const afterSleeps = countMatches(afterBody, SLEEP_OR_RETRY_PATTERN);
    if (afterSleeps > beforeSleeps) {
      return {
        ok: false,
        rejection: "sleep_or_retry_added",
        detail: `sleep/usleep/retry calls added (${beforeSleeps} -> ${afterSleeps}); masking flakiness with a delay or a retry is not a fix.`,
      };
    }
  } else if (SLEEP_OR_RETRY_PATTERN.test(afterBody)) {
    return {
      ok: false,
      rejection: "sleep_or_retry_added",
      detail: "the test now contains a sleep/usleep/retry call.",
    };
  }

  return beforeBody ? { ok: true } : { ok: true, checked: false };
}
