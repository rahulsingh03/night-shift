import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import type { NightShiftEvent } from "../events/EventLog.js";
import { readEventLines } from "../events/readEvents.js";
import { parseIgnoredFlaky } from "../verifier/ignoredFlaky.js";
import { duration, isPlanted, percent } from "./format.js";
import { buildMorningReport, type MorningReport } from "./morningReport.js";
import { isGeneratedPath, isTestPath, type TargetGit } from "./targetGit.js";

/**
 * Everything the morning report shows, built only from one run's files (events.jsonl, queue.sqlite,
 * run.json, fixer-baseline.json, spend.jsonl, attempts/) and from git in the target repo. A value the
 * files do not hold stays null and is rendered as "not recorded"; nothing is estimated or smoothed.
 */

// createRequire, as in QueueStore: Vitest's transform mis-resolves a static node:sqlite import.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };

export const REPORT_SCHEMA_VERSION = 1;
export const DIFF_LINE_CAP = 200;
export const NEEDS_YOU_LIMIT = 5;

export type Verdict = "fixed" | "needs_human" | "regressed" | "ghost" | "broken" | "waiting";
export type CaseGroup = "fixed" | "needs" | "ghost" | "other";
export type EntryGroup = CaseGroup | "system";
export type FixKind = "test-only" | "source" | "both" | "no code change";
export type ConfidenceMode = "rule_of_three" | "counts_only";
export type NeedsOrder = "real_regression_rate" | "rate" | "recent";

/** Inline text: plain, a test id (rendered in mono, labelled when planted), a figure (accent) or other mono text. */
export type Part = { readonly t: string } | { readonly test: string } | { readonly fig: string } | { readonly mono: string };

export interface Tally {
  readonly failed: number;
  readonly runs: number;
}

export interface AfterRuns {
  /** The target alone. */
  readonly isolated: Tally;
  /** The target inside full random-order suites (targetPassed=n/N). */
  readonly inFullSuite: Tally | null;
}

export interface AttemptRecord {
  readonly at: string;
  readonly attempt: string | null;
  readonly outcome: "accepted" | "rejected" | "no_answer" | "infrastructure";
  readonly reason: string;
  readonly error: string | null;
  /** attempts/<file>.diff in the run folder, when the attempt's diff was saved. */
  readonly diffFile: string | null;
}

export interface DiffView {
  readonly status: "shown" | "branch_missing" | "no_branch_recorded" | "git_unavailable" | "commit_unreadable";
  readonly branch: string | null;
  readonly commit: string | null;
  readonly command: string | null;
  readonly lines: readonly string[];
  readonly moreLines: number;
  readonly files: readonly string[];
  readonly omittedGenerated: readonly string[];
}

export interface GhostEvidence {
  readonly normalRounds: Tally | null;
  readonly afterReset: Tally | null;
  readonly adaptiveReruns: string | null;
  readonly orderCheck: string | null;
}

export interface CaseFile {
  readonly id: string;
  readonly testId: string;
  readonly planted: boolean;
  readonly verdict: Verdict;
  readonly group: CaseGroup;
  readonly category: string | null;
  readonly flakeRate: number | null;
  /** The Hunter's model-written guess at the cause, as logged. */
  readonly hypothesis: string | null;
  /** Failures in the Hunter's confirmation runs after a clean reset. */
  readonly before: Tally | null;
  /** Failures in normal rounds before the reset. */
  readonly normalRounds: Tally | null;
  readonly after: AfterRuns | null;
  readonly confidence: string | null;
  readonly attemptsUsed: number | null;
  readonly maxAttempts: number | null;
  readonly attempts: readonly AttemptRecord[];
  readonly fixKind: FixKind | null;
  readonly diff: DiffView | null;
  /** Reason code of the last failure (needs_human, regression), e.g. isolated_run_failed. */
  readonly reason: string | null;
  /** First line of the recorded error text for that failure. */
  readonly reasonText: string | null;
  readonly regressionChecks: { readonly held: number; readonly total: number };
  readonly ghost: GhostEvidence | null;
  readonly firstSeenAt: string | null;
  readonly outcomeAt: string | null;
  readonly lowConfidence: readonly string[];
}

export interface NeedsYouItem {
  readonly caseId: string;
  readonly testId: string;
  readonly planted: boolean;
  readonly title: string;
  readonly reason: string;
  readonly nextStep: string;
  readonly command: string | null;
}

export interface LogEntry {
  readonly at: string;
  readonly group: EntryGroup;
  readonly kind: string;
  readonly parts: readonly Part[];
  readonly caseId: string | null;
  /** True on the one entry per case that carries the case file. */
  readonly holdsCase: boolean;
}

export type TickKind = "finding" | "fix" | "needs" | "ghost" | "crash" | "resume";

export interface Tick {
  readonly at: string;
  readonly kind: TickKind;
  readonly label: string;
  readonly testId: string | null;
}

export interface Span {
  readonly from: string;
  readonly to: string;
  readonly label: string;
}

export interface Timeline {
  readonly start: string;
  readonly end: string;
  readonly ticks: readonly Tick[];
  readonly quiet: readonly Span[];
  readonly dead: readonly Span[];
  readonly firstFinding: string | null;
  readonly lastFinding: string | null;
}

export interface CountLine {
  readonly label: string;
  readonly count: number;
}

export interface Honest {
  readonly workers: MorningReport["workers"];
  readonly sessions: number;
  readonly resumes: readonly Span[];
  readonly modelErrors: readonly CountLine[];
  readonly infrastructure: readonly CountLine[];
  readonly spend: string;
  readonly spendKnown: boolean;
  readonly lowConfidence: readonly { readonly caseId: string; readonly testId: string; readonly why: readonly string[] }[];
  readonly ignoredByVerifier: readonly string[];
  /** The verifier logs at most 5 names per event; true when a logged count was higher than the names given. */
  readonly ignoredPartial: boolean;
  readonly knownBroken: readonly string[];
  readonly planted: readonly { readonly testId: string; readonly verdict: Verdict }[];
  readonly regressionChecks: number;
  readonly regressions: readonly string[];
  readonly runFailed: string | null;
  readonly stopReason: string | null;
}

export interface ReportData {
  readonly schema: number;
  readonly runId: string;
  readonly generatedAt: string;
  readonly targetName: string;
  readonly model: string | null;
  readonly fakeModel: boolean | null;
  readonly startedAt: string;
  readonly endedAt: string;
  /** False when the run had not stopped when its folder was copied (still running, or killed). */
  readonly finished: boolean;
  readonly activeSeconds: number | null;
  readonly runHours: number | null;
  readonly maxUsd: number | null;
  readonly baseCommit: string | null;
  readonly nightShiftCommit: string | null;
  readonly appSubdir: string | null;
  readonly testCommand: "pest" | "other" | null;
  readonly headline: readonly Part[];
  readonly counts: {
    readonly found: number;
    readonly fixed: number;
    readonly fixedWithoutCode: number;
    readonly leftForYou: number;
    readonly waiting: number;
    readonly ghosts: number;
    readonly broken: number;
  };
  readonly hasPlanted: boolean;
  readonly cases: readonly CaseFile[];
  readonly needsYou: readonly NeedsYouItem[];
  readonly logbook: readonly LogEntry[];
  readonly timeline: Timeline;
  readonly honest: Honest;
  /** What this run's files do not record, said once near the end of the report. */
  readonly gaps: readonly string[];
  readonly morning: MorningReport;
}

export interface BuildOptions {
  readonly runDir: string;
  readonly runId: string;
  readonly git: TargetGit | null;
  readonly nightShiftCommit: string | null;
  readonly now: Date;
  readonly confidence?: ConfidenceMode;
  readonly needsOrder?: NeedsOrder;
}

interface RunJson {
  readonly startedAt?: string;
  readonly runHours?: number;
  readonly activeSeconds?: number;
  readonly maxUsd?: number;
  readonly baseCommit?: string;
  readonly targetRepoPath?: string;
  readonly fakeModel?: boolean;
  readonly model?: string | null;
  readonly status?: string;
}

interface QueueRow {
  readonly test_id: string;
  readonly state: string;
  readonly attempts: number;
  readonly flake_rate: number | null;
  readonly category: string | null;
}

interface SpendLine {
  readonly model?: string;
  readonly usd?: number;
  readonly priced?: boolean;
}

// ---------- reading the files ----------

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function readQueue(path: string): Map<string, QueueRow> {
  const rows = new Map<string, QueueRow>();
  if (!existsSync(path)) return rows;
  let db: DatabaseSyncType | null = null;
  try {
    db = new DatabaseSync(path);
    for (const row of db.prepare("SELECT test_id, state, attempts, flake_rate, category FROM tasks").all() as unknown as QueueRow[]) rows.set(row.test_id, row);
  } catch {
    // An unreadable queue leaves only the events to go by.
  } finally {
    db?.close();
  }
  return rows;
}

function readSpendLines(path: string): SpendLine[] | null {
  if (!existsSync(path)) return null;
  const lines: SpendLine[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      lines.push(JSON.parse(line) as SpendLine);
    } catch {
      // a line cut short by a kill
    }
  }
  return lines;
}

// ---------- parsing event details ----------

function field(detail: string, key: string): string | null {
  return new RegExp(`(?:^|\\s)${key}=([^\\s;,]+)`).exec(detail)?.[1] ?? null;
}

/** `passed/total` (e.g. isolated=48/50) as a failure tally. */
function passTally(detail: string, key: string): Tally | null {
  const match = new RegExp(`(?:^|\\s)${key}=(\\d+)/(\\d+)`).exec(detail);
  if (!match) return null;
  const passed = Number(match[1]);
  const runs = Number(match[2]);
  return { failed: runs - passed, runs };
}

function resetTally(detail: string, which: "afterReset" | "beforeReset"): Tally | null {
  const match = new RegExp(`${which} passed=(\\d+) failed=(\\d+)`).exec(detail);
  if (!match) return null;
  const failed = Number(match[2]);
  return { failed, runs: Number(match[1]) + failed };
}

function confirmTally(detail: string): Tally | null {
  const match = /failed=(\d+) of (\d+) runs/.exec(detail);
  return match ? { failed: Number(match[1]), runs: Number(match[2]) } : resetTally(detail, "afterReset");
}

function firstLine(text: string): string {
  return text.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "";
}

/** The error text a verified event carries after ` detail=`. */
function verifiedError(detail: string): string | null {
  const at = detail.indexOf(" detail=");
  return at === -1 ? null : detail.slice(at + " detail=".length).trim() || null;
}

function attemptOf(detail: string): string | null {
  return field(detail, "attempt");
}

function roleOf(detail: string): string {
  return field(detail, "role") ?? "a";
}

// ---------- building the cases ----------

const OUTCOME_TYPES = new Set(["fixed", "needs_human", "regression_detected", "marked_unstable_environment", "marked_broken"]);
const CASE_TYPES = new Set([...OUTCOME_TYPES, "confirmed_flaky"]);
const QUEUE_STATES_SHOWN = new Set(["confirmed_flaky", "fixing", "fixed", "needs_human", "broken", "unstable_environment"]);

function verdictOf(events: readonly NightShiftEvent[], row: QueueRow | undefined): Verdict {
  const lastFixed = events.findLastIndex((e) => e.type === "fixed");
  const regressedAfterFix = events.some((e, i) => e.type === "regression_detected" && i > lastFixed);
  if (regressedAfterFix && lastFixed !== -1) return "regressed";
  const byState: Record<string, Verdict> = {
    fixed: "fixed",
    needs_human: "needs_human",
    unstable_environment: "ghost",
    broken: "broken",
    confirmed_flaky: "waiting",
    fixing: "waiting",
  };
  if (row && byState[row.state]) return byState[row.state]!;
  const last = events.findLast((e) => OUTCOME_TYPES.has(e.type))?.type;
  const byEvent: Record<string, Verdict> = {
    fixed: "fixed",
    needs_human: "needs_human",
    regression_detected: "regressed",
    marked_unstable_environment: "ghost",
    marked_broken: "broken",
  };
  return last ? byEvent[last]! : "waiting";
}

function groupOf(verdict: Verdict): CaseGroup {
  if (verdict === "fixed") return "fixed";
  if (verdict === "ghost") return "ghost";
  if (verdict === "waiting") return "other";
  return "needs";
}

function confidenceText(after: AfterRuns | null, mode: ConfidenceMode): string | null {
  if (!after) return null;
  const runs = after.isolated.runs + (after.inFullSuite?.runs ?? 0);
  const failed = after.isolated.failed + (after.inFullSuite?.failed ?? 0);
  if (mode === "counts_only" || failed > 0 || runs === 0) return null;
  return `0 failures in ${runs} runs: if it still flakes, it fails under ${percent(Math.min(1, 3 / runs))} of the time (95% confidence, computed from these counts by the rule of three)`;
}

function attemptsFor(events: readonly NightShiftEvent[], byTimestamp: ReadonlyMap<string, NightShiftEvent>): AttemptRecord[] {
  const diffs = events.filter((e) => e.type === "attempt_diff_saved");
  const diffFor = (attempt: string | null): string | null => {
    const number = attempt?.split("/")[0];
    return diffs.find((e) => field(e.detail, "attempt") === number)?.detail.match(/path=(\S+)/)?.[1] ?? null;
  };
  const records: AttemptRecord[] = [];
  let attemptNo = 0;
  for (const event of events) {
    if (event.type === "claimed") attemptNo += 1;
    const claimed = /attempt (\d+\/\d+)/.exec(event.detail)?.[1] ?? null;
    const fallback = attemptNo > 0 ? String(attemptNo) : null;
    if (event.type === "verified") {
      const ok = field(event.detail, "ok") === "true";
      const label = claimed ?? fallback;
      records.push({
        at: event.timestamp,
        attempt: label,
        outcome: ok ? "accepted" : "rejected",
        reason: field(event.detail, "reason") ?? "not recorded",
        error: ok ? null : firstLine(verifiedError(event.detail) ?? "") || null,
        diffFile: diffFor(label),
      });
    } else if (event.type === "model_no_final_response") {
      const label = attemptOf(event.detail);
      records.push({ at: event.timestamp, attempt: label, outcome: "no_answer", reason: field(event.detail, "reason") ?? "no final answer", error: null, diffFile: diffFor(label) });
    } else if (event.type === "infrastructure_failure") {
      const label = attemptOf(event.detail);
      const source = /verified event at (\S+)/.exec(event.detail)?.[1];
      const verified = source ? byTimestamp.get(source) : undefined;
      if (verified) records.pop(); // the verified event just before it is the same attempt
      records.push({
        at: event.timestamp,
        attempt: label,
        outcome: "infrastructure",
        reason: field(event.detail, "reason") ?? "infrastructure_failure",
        error: verified ? firstLine(verifiedError(verified.detail) ?? "") || null : null,
        diffFile: diffFor(label),
      });
    }
  }
  return records;
}

function diffView(branch: string | null, git: TargetGit | null): { diff: DiffView; fixKind: FixKind | null } {
  const empty = { branch, commit: null, command: null, lines: [], moreLines: 0, files: [], omittedGenerated: [] };
  if (!branch) return { diff: { ...empty, status: "no_branch_recorded" }, fixKind: null };
  if (!git) return { diff: { ...empty, status: "git_unavailable" }, fixKind: null };
  const commit = git.tipOf(branch);
  if (!commit) return { diff: { ...empty, status: "branch_missing" }, fixKind: null };
  const command = `git show ${commit.slice(0, 12)}`;
  const changed = git.changedFiles(commit);
  if (changed === null) return { diff: { ...empty, commit, command, status: "commit_unreadable" }, fixKind: null };
  const files = changed.filter((file) => !isGeneratedPath(file.path)).map((file) => file.path);
  const omittedGenerated = changed.filter((file) => isGeneratedPath(file.path)).map((file) => file.path);
  const patch = git.patch(commit, files) ?? "";
  const all = patch.length > 0 ? patch.replace(/\n$/, "").split("\n") : [];
  const tests = files.filter(isTestPath).length;
  let fixKind: FixKind = "both";
  if (files.length === 0) fixKind = "no code change";
  else if (tests === files.length) fixKind = "test-only";
  else if (tests === 0) fixKind = "source";
  return {
    diff: { status: "shown", branch, commit, command, lines: all.slice(0, DIFF_LINE_CAP), moreLines: Math.max(0, all.length - DIFF_LINE_CAP), files, omittedGenerated },
    fixKind,
  };
}

function lowConfidenceReasons(verdict: Verdict, fixKind: FixKind | null, lastVerified: NightShiftEvent | undefined): string[] {
  if (verdict !== "fixed") return [];
  const why: string[] = [];
  if (fixKind === "no code change") why.push("the fix commit changes only Night Shift's generated files, no code");
  if (lastVerified?.detail.includes("guard=not_checked")) why.push("the anti-cheat check could not find the test in its file (guard=not_checked)");
  if (lastVerified?.detail.includes("error>")) why.push("a full-suite run errored and was repeated before it passed");
  return why;
}

interface CaseInputs {
  readonly testId: string;
  readonly index: number;
  readonly events: readonly NightShiftEvent[];
  readonly row: QueueRow | undefined;
  readonly byTimestamp: ReadonlyMap<string, NightShiftEvent>;
  readonly git: TargetGit | null;
  readonly confidence: ConfidenceMode;
}

function buildCase({ testId, index, events, row, byTimestamp, git, confidence }: CaseInputs): CaseFile {
  const verdict = verdictOf(events, row);
  const confirmed = events.find((e) => e.type === "confirmed_flaky");
  const classified = events.findLast((e) => e.type === "flake_classified");
  const ghostEvent = events.findLast((e) => e.type === "marked_unstable_environment");
  const lastVerified = events.findLast((e) => e.type === "verified");
  const accepted = events.findLast((e) => e.type === "verified" && field(e.detail, "ok") === "true");
  const failure = events.findLast((e) => e.type === "needs_human" || e.type === "regression_detected");
  const branch = events.findLast((e) => e.type === "branch_created")?.detail.trim() || null;
  const showDiff = verdict === "fixed" || verdict === "regressed";
  const { diff, fixKind } = showDiff ? diffView(branch, git) : { diff: null, fixKind: null };
  const after: AfterRuns | null = accepted ? { isolated: passTally(accepted.detail, "isolated") ?? { failed: 0, runs: 0 }, inFullSuite: passTally(accepted.detail, "targetPassed") } : null;
  const hypothesisAt = confirmed ? confirmed.detail.indexOf("[hypothesis]") : -1;
  const hypothesis = confirmed && hypothesisAt !== -1 ? confirmed.detail.slice(hypothesisAt + "[hypothesis]".length).trim() || null : null;
  const checks = events.filter((e) => e.type === "regression_check_finished");

  let reasonText: string | null = null;
  if (failure) {
    const source = /verified event at (\S+)/.exec(failure.detail)?.[1];
    const verified = source ? byTimestamp.get(source) : undefined;
    reasonText = firstLine((verified ? verifiedError(verified.detail) : null) ?? failure.detail.replace(/; error text in the .*$/, "")) || null;
  }
  const lastAttempt = [...events].reverse().map((e) => /attempt[= ](\d+)\/(\d+)/.exec(e.detail)).find((m) => m !== null);
  const evidenceSource = ghostEvent ?? classified;
  let attemptsUsed: number | null = lastAttempt ? Number(lastAttempt[1]) : null;
  if (row && row.attempts > 0) attemptsUsed = row.attempts;
  let reason: string | null = null;
  if (failure) reason = field(failure.detail, "reason") ?? (failure.type === "regression_detected" ? "regression" : null);

  return {
    id: `case-${index + 1}`,
    testId,
    planted: isPlanted(testId),
    verdict,
    group: groupOf(verdict),
    category: row?.category ?? (confirmed ? field(confirmed.detail, "category") : null),
    flakeRate: row?.flake_rate ?? (confirmed ? Number(field(confirmed.detail, "flakeRate")) || null : null),
    hypothesis,
    before: confirmed ? confirmTally(confirmed.detail) : null,
    normalRounds: evidenceSource ? resetTally(evidenceSource.detail, "beforeReset") : null,
    after,
    confidence: confidenceText(after, confidence),
    attemptsUsed,
    maxAttempts: lastAttempt ? Number(lastAttempt[2]) : null,
    attempts: attemptsFor(events, byTimestamp),
    fixKind,
    diff,
    reason,
    reasonText,
    regressionChecks: { held: checks.filter((e) => field(e.detail, "holds") === "true").length, total: checks.length },
    ghost: ghostEvent
      ? {
          normalRounds: resetTally(ghostEvent.detail, "beforeReset"),
          afterReset: resetTally(ghostEvent.detail, "afterReset"),
          adaptiveReruns: field(ghostEvent.detail, "adaptiveReruns"),
          orderCheck: /orderCheck (.*)$/.exec(ghostEvent.detail)?.[1]?.trim() ?? null,
        }
      : null,
    firstSeenAt: events[0]?.timestamp ?? null,
    outcomeAt: events.findLast((e) => OUTCOME_TYPES.has(e.type))?.timestamp ?? null,
    lowConfidence: lowConfidenceReasons(verdict, fixKind, lastVerified),
  };
}

// ---------- needs you ----------

const NEXT_STEPS: Record<string, string> = {
  isolated_run_failed: "Run it alone a few times and read the failing assertion: none of the Fixer's edits made it pass on its own.",
  full_suite_run_failed: "Run the full suite in random order a few times: it passes alone but still fails among the other tests.",
  new_failure_outside_history: "Check the test named in the reason: the fix broke a test that had never failed before.",
  target_errored: "Check the test environment first: the test crashed before it finished, twice.",
  infrastructure_failure: "Check that MySQL and Redis were healthy, then retry it: the attempt failed on the environment, not the test.",
  model_no_final_response: "The model gave no answer in its attempts; fix it by hand or try a stronger model.",
  test_not_found: "Check whether the test was renamed or removed: Night Shift could not find it.",
  no_source_file: "Find the test's source file by hand: Night Shift could not map it to a file.",
  regression: "Re-run it: the fix held when it was made but failed a later re-check.",
};

function nextStepFor(reason: string | null): string {
  if (reason && NEXT_STEPS[reason]) return NEXT_STEPS[reason]!;
  if (reason === "test_removed" || reason === "test_skipped" || reason === "assertions_removed" || reason === "sleep_or_retry_added") {
    return "Fix it by hand: the Fixer's last edit tried to weaken the test (removed, skipped, fewer assertions, or a sleep/retry) and was rejected.";
  }
  return "Read the case file and the recorded error, then reproduce it locally.";
}

function shellQuote(text: string): string {
  return "'" + text.replace(/'/g, "'\\''") + "'";
}

function rerunCommand(testId: string, appSubdir: string | null, testCommand: ReportData["testCommand"]): string | null {
  if (testCommand !== "pest") return null;
  const method = testId.split("::").slice(1).join("::") || testId;
  const pattern = method.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const cd = appSubdir && appSubdir !== "." ? `cd ${shellQuote(appSubdir)} && ` : "";
  return `${cd}vendor/bin/pest --filter ${shellQuote(pattern)}`;
}

function needsYou(cases: readonly CaseFile[], order: NeedsOrder, appSubdir: string | null, testCommand: ReportData["testCommand"]): NeedsYouItem[] {
  const candidates = cases.filter((c) => c.group === "needs" || c.fixKind === "no code change");
  const rank = (c: CaseFile): number => {
    if (c.verdict === "regressed") return 0;
    if (c.verdict === "needs_human") return 1;
    if (c.fixKind === "no code change") return 2;
    return 3;
  };
  const byRate = (a: CaseFile, b: CaseFile): number => (b.flakeRate ?? -1) - (a.flakeRate ?? -1);
  const byRecent = (a: CaseFile, b: CaseFile): number => (b.outcomeAt ?? "").localeCompare(a.outcomeAt ?? "");
  const sorted = [...candidates].sort((a, b) => {
    if (order === "rate") return byRate(a, b) || byRecent(a, b);
    if (order === "recent") return byRecent(a, b);
    return Number(a.planted) - Number(b.planted) || rank(a) - rank(b) || byRate(a, b) || byRecent(a, b);
  });
  return sorted.slice(0, NEEDS_YOU_LIMIT).map((c) => {
    if (c.verdict === "fixed") {
      return {
        caseId: c.id,
        testId: c.testId,
        planted: c.planted,
        title: "Fixed with no code change",
        reason: "The fix commit changes only Night Shift's generated files (.env.testing, phpunit.nightshift.xml), no test or source code.",
        nextStep: "Look at the commit, then treat the test as still flaky: nothing in the code changed, so the 60 passing runs may have been luck.",
        command: c.diff?.command ?? null,
      };
    }
    if (c.verdict === "broken") {
      return {
        caseId: c.id,
        testId: c.testId,
        planted: c.planted,
        title: "Fails every time",
        reason: "It failed in every round, so it is broken rather than flaky; Night Shift reports it and never tries to fix it.",
        nextStep: "Run it alone and fix the failure; it is not a flake.",
        command: rerunCommand(c.testId, appSubdir, testCommand),
      };
    }
    const reasonCode = c.reason ?? "not recorded";
    const attemptWord = c.attemptsUsed === 1 ? "attempt" : "attempts";
    return {
      caseId: c.id,
      testId: c.testId,
      planted: c.planted,
      title: c.verdict === "regressed" ? "Fix stopped holding" : `Gave up after ${c.attemptsUsed ?? "?"} ${attemptWord}`,
      reason: c.reasonText ? `${reasonCode}: ${c.reasonText}` : reasonCode,
      nextStep: nextStepFor(c.verdict === "regressed" ? "regression" : c.reason),
      command: rerunCommand(c.testId, appSubdir, testCommand),
    };
  });
}

// ---------- logbook ----------

function testParts(prefix: string, testId: string, suffix: string): Part[] {
  return [{ t: prefix }, { test: testId }, { t: suffix }];
}

function tallyText(tally: Tally | null): string {
  return tally ? `${tally.failed} of ${tally.runs}` : "not recorded";
}

type EntryDraft = Omit<LogEntry, "holdsCase" | "group" | "caseId"> & { readonly testId: string | null; readonly system?: boolean };

/** One logbook entry for an event worth telling, in plain words; null for the rest (rounds, heartbeats...). */
function entryFor(event: NightShiftEvent, target: string): EntryDraft | null {
  const base = { at: event.timestamp, testId: event.task };
  const test = event.task ?? "";
  const d = event.detail;
  switch (event.type) {
    case "run_started":
      return { ...base, kind: "start", system: true, parts: [{ t: "Night Shift started watching " }, { fig: target }, { t: " with " }, { mono: field(d, "model") ?? "no model" }, { t: "." }] };
    case "run_resumed":
      return { ...base, kind: "resume", system: true, parts: [{ t: `Resumed the run (previous stop: ${field(d, "previousStop") ?? "not recorded"}).` }] };
    case "run_stopped":
      return { ...base, kind: "stop", system: true, parts: [{ t: "Stopped: " }, { mono: d || "no reason recorded" }, { t: "." }] };
    case "run_failed":
      return { ...base, kind: "crash", system: true, parts: [{ t: "The run failed: " }, { mono: d }, { t: "." }] };
    case "worker_crashed":
      return { ...base, kind: "crash", system: true, parts: [{ t: `The ${roleOf(d)} worker crashed (exit ${field(d, "exitCode") ?? "?"}, signal ${field(d, "signal") ?? "?"}).` }] };
    case "worker_restarted":
      return { ...base, kind: "crash", system: true, parts: [{ t: `The ${roleOf(d)} worker was restarted (restart ${field(d, "restartCount") ?? "?"}).` }] };
    case "worker_halted":
      return { ...base, kind: "crash", system: true, parts: [{ t: "A worker stopped for good: " }, { mono: firstLine(d) }] };
    case "baseline_computed":
      return { ...base, kind: "system", system: true, parts: [{ t: `Baseline: ${/knownBroken=(\d+)/.exec(d)?.[1] ?? "?"} test(s) fail on the untouched code and are not held against any fix.` }] };
    case "soak_started":
      return { ...base, kind: "system", system: true, parts: [{ t: "The queue went quiet; the Hunter kept running rounds with fresh seeds." }] };
    case "soak_ended":
      return { ...base, kind: "system", system: true, parts: [{ t: `Soak ended: ${d}.` }] };
    case "confirmed_flaky":
      return { ...base, kind: "finding", parts: [...testParts("Found ", test, `: failed ${tallyText(confirmTally(d))} runs after a clean reset. Suspected cause: `), { mono: field(d, "category") ?? "not recorded" }, { t: "." }] };
    case "marked_unstable_environment":
      return { ...base, kind: "ghost", parts: testParts("", test, ` failed ${tallyText(resetTally(d, "beforeReset"))} times in normal rounds, then ${tallyText(resetTally(d, "afterReset"))} after a reset. Filed as a ghost: could not reproduce.`) };
    case "marked_broken":
      return { ...base, kind: "needs", parts: testParts("", test, " failed every time. Reported as broken, never \"fixed\".") };
    case "verified":
      if (field(d, "ok") === "true") return null;
      return { ...base, kind: "attempt", parts: testParts("An attempt on ", test, ` was rejected: `).concat([{ mono: field(d, "reason") ?? "not recorded" }, { t: ` (alone: passed ${field(d, "isolated") ?? "?"}).` }]) };
    case "model_no_final_response":
      return { ...base, kind: "attempt", parts: testParts(`Attempt ${attemptOf(d) ?? "?"} on `, test, `: the model gave no final answer (${field(d, "reason") ?? "?"}, turn ${field(d, "turn") ?? "?"}).`) };
    case "infrastructure_failure":
      return { ...base, kind: "attempt", parts: testParts(`Attempt ${attemptOf(d) ?? "?"} on `, test, " hit an infrastructure failure.") };
    case "fixed":
      return { ...base, kind: "fix", parts: testParts("Fixed ", test, ".") };
    case "needs_human":
      return { ...base, kind: "needs", parts: testParts("Gave up on ", test, ` after attempt ${attemptOf(d) ?? "?"}: `).concat([{ mono: field(d, "reason") ?? "not recorded" }, { t: ". Left for you." }]) };
    case "regression_detected":
      return { ...base, kind: "needs", parts: testParts("The fix for ", test, " no longer holds in a re-check.") };
    default:
      return null;
  }
}

function buildLogbook(events: readonly NightShiftEvent[], target: string, caseIdOf: ReadonlyMap<string, CaseFile>): LogEntry[] {
  const drafts = events.map((event) => entryFor(event, target)).filter((draft): draft is EntryDraft => draft !== null);
  const holder = new Map<string, number>();
  drafts.forEach((draft, index) => {
    const found = draft.testId ? caseIdOf.get(draft.testId) : undefined;
    if (!found) return;
    const outcome = ["fix", "needs", "ghost"].includes(draft.kind);
    if (outcome || !holder.has(found.id)) holder.set(found.id, index);
  });
  return drafts.map((draft, index) => {
    const found = draft.testId ? caseIdOf.get(draft.testId) : undefined;
    return {
      at: draft.at,
      kind: draft.kind,
      parts: draft.parts,
      group: draft.system || !found ? "system" : found.group,
      caseId: found?.id ?? null,
      holdsCase: found ? holder.get(found.id) === index : false,
    };
  });
}

// ---------- timeline ----------

const QUIET_WINDOW_MS = 15 * 60 * 1000;

function buildTimeline(events: readonly NightShiftEvent[], start: string, end: string): Timeline {
  const ticks: Tick[] = [];
  const seenFinding = new Set<string>();
  const kinds: Record<string, TickKind> = {
    fixed: "fix",
    needs_human: "needs",
    regression_detected: "needs",
    marked_broken: "needs",
    marked_unstable_environment: "ghost",
    worker_crashed: "crash",
    worker_restarted: "crash",
    worker_halted: "crash",
    run_failed: "crash",
    run_resumed: "resume",
  };
  const labels: Record<TickKind, string> = { finding: "found flaky", fix: "fixed", needs: "left for you", ghost: "could not reproduce", crash: "crash or restart", resume: "resumed" };
  for (const event of events) {
    let kind: TickKind | undefined = kinds[event.type];
    if (event.type === "confirmed_flaky" && event.task && !seenFinding.has(event.task)) {
      seenFinding.add(event.task);
      kind = "finding";
    }
    if (!kind) continue;
    const who = !event.task && event.type.startsWith("worker_") ? `${roleOf(event.detail)} worker` : null;
    ticks.push({ at: event.timestamp, kind, label: who ? `${labels[kind]} (${who})` : labels[kind], testId: event.task });
  }

  const startMs = Date.parse(start);
  const windows = events
    .filter((e) => e.type === "status" && e.agent === "hunter" && /newFindings=0\b/.test(e.detail))
    .map((e) => [Math.max(startMs, Date.parse(e.timestamp) - QUIET_WINDOW_MS), Date.parse(e.timestamp)] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const window of windows) {
    const last = merged.at(-1);
    if (last && window[0] <= last[1] + 60_000) last[1] = Math.max(last[1], window[1]);
    else merged.push([...window]);
  }
  const quiet = merged.map(([from, to]) => ({ from: new Date(from).toISOString(), to: new Date(to).toISOString(), label: "quiet, nothing new found" }));

  const dead: Span[] = [];
  events.forEach((event, index) => {
    if (event.type !== "run_resumed" || index === 0) return;
    dead.push({ from: events[index - 1]!.timestamp, to: event.timestamp, label: `stopped, no process running (previous stop: ${field(event.detail, "previousStop") ?? "not recorded"})` });
  });
  const findings = ticks.filter((tick) => tick.kind === "finding");
  return { start, end, ticks, quiet, dead, firstFinding: findings[0]?.at ?? null, lastFinding: findings.at(-1)?.at ?? null };
}

// ---------- honest ----------

function countBy(values: readonly string[]): CountLine[] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

function spendText(lines: SpendLine[] | null, maxUsd: number | null, fakeModel: boolean | null): { text: string; known: boolean } {
  const budget = maxUsd === null ? "budget not recorded" : `budget $${maxUsd.toFixed(2)}`;
  if (lines === null) return fakeModel ? { text: `$0.00: fake model, no model calls (${budget})`, known: true } : { text: `spend not recorded (${budget})`, known: false };
  const unpriced = [...new Set(lines.filter((line) => line.priced === false).map((line) => line.model ?? "unknown model"))];
  if (unpriced.length > 0) return { text: `spend unknown: no price for ${unpriced.join(", ")} (${budget}; ${lines.length} model calls recorded)`, known: false };
  const total = lines.reduce((sum, line) => sum + (line.usd ?? 0), 0);
  return { text: maxUsd === null ? `spent $${total.toFixed(2)} (${budget})` : `spent $${total.toFixed(2)} of $${maxUsd.toFixed(2)}`, known: true };
}

const INFRA_TYPES = new Set(["infrastructure_failure", "fixer_waiting_for_infrastructure", "cycle_error", "worker_halted"]);

function buildHonest(events: readonly NightShiftEvent[], cases: readonly CaseFile[], morning: MorningReport, spend: { text: string; known: boolean }, knownBroken: readonly string[]): Honest {
  const verified = events.filter((e) => e.type === "verified");
  const ignored = [...new Set(verified.flatMap((e) => parseIgnoredFlaky(e.detail)))].sort((a, b) => a.localeCompare(b));
  const ignoredPartial = verified.some((e) => Number(/ignoredFlaky=(\d+)/.exec(e.detail)?.[1] ?? 0) > parseIgnoredFlaky(e.detail).length);
  const resumes: Span[] = [];
  events.forEach((event, index) => {
    if (event.type === "run_resumed") resumes.push({ from: events[index - 1]?.timestamp ?? event.timestamp, to: event.timestamp, label: field(event.detail, "previousStop") ?? "not recorded" });
  });
  return {
    workers: morning.workers,
    sessions: morning.sessions,
    resumes,
    modelErrors: countBy([
      ...events.filter((e) => e.type === "model_no_final_response").map((e) => `no final answer: ${field(e.detail, "reason") ?? "reason not recorded"}`),
      ...events.filter((e) => e.type === "run_failed" && e.detail.includes("model_key_rejected")).map(() => "model key rejected (401/403)"),
    ]),
    infrastructure: countBy([
      ...events.filter((e) => INFRA_TYPES.has(e.type)).map((e) => e.type.replace(/_/g, " ")),
      ...verified.filter((e) => field(e.detail, "reason") === "target_errored").map(() => "target errored twice"),
    ]),
    spend: spend.text,
    spendKnown: spend.known,
    lowConfidence: cases.filter((c) => c.lowConfidence.length > 0).map((c) => ({ caseId: c.id, testId: c.testId, why: c.lowConfidence })),
    ignoredByVerifier: ignored,
    ignoredPartial,
    knownBroken,
    planted: cases.filter((c) => c.planted).map((c) => ({ testId: c.testId, verdict: c.verdict })),
    regressionChecks: morning.regressionChecks,
    regressions: morning.regressions,
    runFailed: morning.runFailed,
    stopReason: morning.stopReason,
  };
}

// ---------- headline ----------

function headline(target: string, finished: boolean, activeSeconds: number | null, counts: ReportData["counts"], durationText: string | null): Part[] {
  const parts: Part[] = [{ t: finished ? "While you slept, Night Shift watched " : "Night Shift has been watching " }, { fig: target }];
  parts.push(durationText ? { t: " for " } : { t: " (watch time not recorded)" });
  if (durationText) parts.push({ fig: durationText });
  if (!finished && activeSeconds !== null) parts.push({ t: " so far" });
  if (counts.found === 0) parts.push({ t: ", found no flaky tests" });
  else parts.push({ t: ", found " }, { fig: String(counts.found) }, { t: counts.found === 1 ? " flaky test" : " flaky tests" });
  if (counts.fixed === 0) parts.push({ t: ", fixed none" });
  else parts.push({ t: ", fixed " }, { fig: String(counts.fixed) });
  if (counts.fixedWithoutCode > 0) parts.push({ t: " (" }, { fig: String(counts.fixedWithoutCode) }, { t: " with no code change)" });
  if (counts.leftForYou === 0) parts.push({ t: ", and left nothing for you" });
  else parts.push({ t: ", and left " }, { fig: String(counts.leftForYou) }, { t: " for you" });
  if (counts.waiting > 0) parts.push({ t: ", with " }, { fig: String(counts.waiting) }, { t: " still in the queue" });
  parts.push({ t: "." });
  return parts;
}

// ---------- entry point ----------

export function buildReportData(options: BuildOptions): ReportData {
  const { runDir, runId } = options;
  const events = readEventLines(join(runDir, "events.jsonl"));
  const run = readJson<RunJson>(join(runDir, "run.json")) ?? {};
  const queue = readQueue(join(runDir, "queue.sqlite"));
  const baseline = readJson<{ knownBroken?: string[] }>(join(runDir, "fixer-baseline.json"));
  const spendLines = readSpendLines(join(runDir, "spend.jsonl"));
  // needs_human, retrying and infrastructure_failure point at "the verified event at <timestamp>" for their error text.
  const byTimestamp = new Map(events.filter((event) => event.type === "verified").map((event) => [event.timestamp, event] as const));
  const config = events.find((e) => e.type === "config_resolved" && e.agent === "supervisor")?.detail ?? "";
  const template = events.find((e) => e.type === "round_template")?.detail ?? "";

  const testIds: string[] = [];
  const eventsOf = new Map<string, NightShiftEvent[]>();
  for (const event of events) {
    if (!event.task) continue;
    const list = eventsOf.get(event.task) ?? [];
    list.push(event);
    eventsOf.set(event.task, list);
    if (CASE_TYPES.has(event.type) && !testIds.includes(event.task)) testIds.push(event.task);
  }
  for (const row of queue.values()) if (QUEUE_STATES_SHOWN.has(row.state) && !testIds.includes(row.test_id)) testIds.push(row.test_id);

  const cases = testIds.map((testId, index) =>
    buildCase({ testId, index, events: eventsOf.get(testId) ?? [], row: queue.get(testId), byTimestamp, git: options.git, confidence: options.confidence ?? "rule_of_three" })
  );
  const caseOf = new Map(cases.map((c) => [c.testId, c] as const));

  const startedAt = run.startedAt ?? events[0]?.timestamp ?? options.now.toISOString();
  const endedAt = events.at(-1)?.timestamp ?? startedAt;
  const latestSession = events.slice(Math.max(0, events.findLastIndex((e) => e.type === "run_resumed")));
  const finished = latestSession.some((e) => e.type === "run_stopped") || (run.status === "stopped" && events.length === 0);
  const targetPath = run.targetRepoPath ?? field(config, "targetRepoPath");
  const targetName = targetPath ? basename(targetPath) : "the target repo";
  const appSubdir = field(config, "appSubdir");
  let testCommand: ReportData["testCommand"] = null;
  if (template) testCommand = /\bpest\b/.test(template) ? "pest" : "other";
  const activeSeconds = typeof run.activeSeconds === "number" ? run.activeSeconds : null;

  const fixed = cases.filter((c) => c.verdict === "fixed");
  const counts = {
    found: new Set(events.filter((e) => e.type === "confirmed_flaky").map((e) => e.task)).size,
    fixed: fixed.length,
    fixedWithoutCode: fixed.filter((c) => c.fixKind === "no code change").length,
    leftForYou: cases.filter((c) => c.verdict === "needs_human" || c.verdict === "regressed").length,
    waiting: cases.filter((c) => c.verdict === "waiting").length,
    ghosts: cases.filter((c) => c.verdict === "ghost").length,
    broken: cases.filter((c) => c.verdict === "broken").length,
  };
  const spend = spendText(spendLines, typeof run.maxUsd === "number" ? run.maxUsd : null, run.fakeModel ?? null);
  const morning = buildMorningReport(runId, events, spend.text);
  const knownBroken = baseline?.knownBroken ?? [];
  const durationText = activeSeconds === null ? null : duration(activeSeconds);

  const gaps: string[] = [];
  if (events.length === 0) gaps.push("events.jsonl is missing or empty: almost nothing about this run is recorded.");
  if (!existsSync(join(runDir, "run.json"))) gaps.push("run.json is missing: start time, budget, model and commit are not recorded.");
  if (!existsSync(join(runDir, "queue.sqlite"))) gaps.push("queue.sqlite is missing: task states come from the events alone.");
  if (cases.some((c) => c.attempts.some((a) => a.outcome !== "accepted" && a.diffFile === null))) gaps.push("Rejected attempts' diffs were not saved for this run (attempts/ was added later), so only accepted fixes show a diff.");
  if (fixed.length > 0) gaps.push("Fix commit hashes are not in the events; they are read from each fix branch's tip in the target repo at report time.");
  if (options.nightShiftCommit) gaps.push("The Night Shift commit is the one checked out when this report was made; runs do not record their own.");
  if (fixed.length > 0 && options.confidence !== "counts_only") gaps.push("Runs record no confidence value; the confidence shown is computed from the recorded counts.");

  return {
    schema: REPORT_SCHEMA_VERSION,
    runId,
    generatedAt: options.now.toISOString(),
    targetName,
    model: run.model ?? field(config, "model"),
    fakeModel: run.fakeModel ?? null,
    startedAt,
    endedAt,
    finished,
    activeSeconds,
    runHours: typeof run.runHours === "number" ? run.runHours : null,
    maxUsd: typeof run.maxUsd === "number" ? run.maxUsd : null,
    baseCommit: run.baseCommit ?? null,
    nightShiftCommit: options.nightShiftCommit,
    appSubdir,
    testCommand,
    headline: headline(targetName, finished, activeSeconds, counts, durationText),
    counts,
    hasPlanted: cases.some((c) => c.planted) || knownBroken.some(isPlanted),
    cases,
    needsYou: needsYou(cases, options.needsOrder ?? "real_regression_rate", appSubdir, testCommand),
    logbook: buildLogbook(events, targetName, caseOf),
    timeline: buildTimeline(events, startedAt, endedAt),
    honest: buildHonest(events, cases, morning, spend, knownBroken),
    gaps,
    morning,
  };
}
