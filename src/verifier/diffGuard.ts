export type DiffGuardRejection =
  | "test_removed"
  | "test_skipped"
  | "assertions_removed"
  | "sleep_or_retry_added";

export interface DiffGuardResult {
  readonly ok: boolean;
  readonly rejection?: DiffGuardRejection;
  readonly detail?: string;
}

/**
 * Extracts the body of one Pest `it('<name>', function () { ... });` call (or the PHPUnit
 * `function test_name()` / `function it_...()` equivalent), by counting braces from the opening
 * `{` that follows the call, so nested closures inside the body do not end the match early. Named
 * capture only on the opening line; the body itself is taken by brace-balance, not by regex.
 */
function extractTestBody(source: string, testName: string): string | null {
  const escapedName = testName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pestCallPattern = new RegExp(`it\\(\\s*(['"])${escapedName}\\1`);
  const match = pestCallPattern.exec(source);
  if (!match) return null;

  const braceOpen = source.indexOf("{", match.index);
  if (braceOpen === -1) return null;

  let depth = 0;
  for (let i = braceOpen; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(braceOpen, i + 1);
    }
  }
  return null; // unbalanced braces; treat as not found rather than guessing
}

function countMatches(text: string, pattern: RegExp): number {
  return text.match(new RegExp(pattern, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`))?.length ?? 0;
}

const ASSERTION_PATTERN = /\bexpect\s*\(|->assert[A-Za-z]*\s*\(|\bassert[A-Za-z]*\s*\(/g;
const SLEEP_OR_RETRY_PATTERN = /\busleep\s*\(|\bsleep\s*\(|->retry\s*\(|\bretry\s*\(/g;
const SKIP_PATTERN = /->skip\s*\(|markTestSkipped|markTestIncomplete/;

/**
 * Plain-code guard the Verifier runs on a candidate fix before trusting its green test run, per
 * the brief: reject a diff that only skips or deletes the test, removes assertions, or adds
 * sleeps/retries to make a flaky test "pass" by hiding it rather than fixing it. Limits: this is a
 * textual heuristic over one named test() call, not a PHP parser — a fix that restructures the test
 * body heavily (renaming it, splitting it into a dataset) can evade or false-positive here, which
 * is why the brief's 50x + 10x pass requirement is the primary gate and this is a second check.
 */
export function checkDiffGuard(beforeSource: string, afterSource: string, testName: string): DiffGuardResult {
  const beforeBody = extractTestBody(beforeSource, testName);
  const afterBody = extractTestBody(afterSource, testName);

  if (beforeBody && !afterBody) {
    return { ok: false, rejection: "test_removed", detail: `"${testName}" no longer appears in the file.` };
  }
  if (!afterBody) {
    // Nothing to check further (and nothing to compare against if it was never found before
    // either — e.g. the test was renamed as part of a dataset-style refactor the Fixer made).
    return { ok: true };
  }
  if (SKIP_PATTERN.test(afterBody) && !(beforeBody && SKIP_PATTERN.test(beforeBody))) {
    return { ok: false, rejection: "test_skipped", detail: `"${testName}" now calls skip()/markTestSkipped/markTestIncomplete.` };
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

  return { ok: true };
}
