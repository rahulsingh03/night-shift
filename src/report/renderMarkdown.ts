import { clockUtc, dateUtc, isPlanted, percent, PLANTED_DISCLOSURE, PLANTED_LABEL, plural, relativeTime, shortTestName } from "./format.js";
import type { CaseFile, Part, ReportData, Tally, Verdict } from "./reportData.js";

/** Inline code that survives backticks inside the text. */
function code(text: string): string {
  const clean = text.replace(/\n/g, " ");
  return clean.includes("`") ? "`` " + clean + " ``" : "`" + clean + "`";
}

function when(condition: unknown, text: string): string {
  return condition ? text : "";
}

function test(testId: string, full = false): string {
  const shown = code(full ? testId : shortTestName(testId));
  return shown + when(isPlanted(testId), ` (${PLANTED_LABEL})`);
}

function partText(part: Part): string {
  if ("test" in part) return test(part.test);
  if ("fig" in part) return `**${part.fig}**`;
  if ("mono" in part) return code(part.mono);
  return part.t;
}

function parts(list: readonly Part[]): string {
  return list.map(partText).join("");
}

const VERDICT_TEXT: Record<Verdict, string> = {
  fixed: "[fixed]",
  needs_human: "[needs you]",
  regressed: "[fix stopped holding]",
  broken: "[broken]",
  ghost: "[ghost: could not reproduce]",
  waiting: "[still flaky, in the queue]",
};

function tally(t: Tally | null, suffix = ""): string {
  if (!t) return "not recorded";
  const share = when(t.runs > 0, ` (${percent(t.failed / Math.max(1, t.runs))})`);
  return `failed ${t.failed} of ${t.runs}${suffix}${share}`;
}

function modelText(data: ReportData): string {
  if (data.fakeModel) return "fake model (no calls)";
  return data.model ?? "not recorded";
}

function beforeText(c: CaseFile): string {
  if (!c.before) return "not recorded";
  return `${tally(c.before)} after a clean reset${when(c.normalRounds, "; " + tally(c.normalRounds) + " in normal rounds")}`;
}

function afterText(c: CaseFile): string {
  if (!c.after) return c.verdict === "fixed" ? "not recorded" : "no fix was accepted";
  return tally(c.after.isolated, " alone") + when(c.after.inFullSuite, "; " + tally(c.after.inFullSuite, " in full random-order suites"));
}

function attemptsText(c: CaseFile): string {
  if (c.attemptsUsed === null) return "not recorded";
  return `${c.attemptsUsed}${when(c.maxAttempts, " of " + String(c.maxAttempts))}`;
}

function commitText(c: CaseFile): string {
  if (c.diff?.commit) return code(c.diff.commit.slice(0, 12));
  if (c.diff?.status === "branch_missing") return "branch no longer exists";
  return "not recorded";
}

function diffSection(c: CaseFile): string[] {
  const diff = c.diff;
  if (!diff) return [];
  if (diff.status === "branch_missing") return ["", `The fix branch ${code(diff.branch ?? "")} no longer exists, so its diff cannot be shown.`];
  if (diff.status !== "shown") return ["", `Diff not shown: ${diff.status.replace(/_/g, " ")}.`];
  const lines = [""];
  if (diff.omittedGenerated.length > 0) lines.push(`Left out (Night Shift's generated files): ${diff.omittedGenerated.map(code).join(", ")}`, "");
  if (diff.lines.length === 0) lines.push("This commit changes no code: only Night Shift's generated files.");
  else {
    const fence = diff.lines.some((line) => line.includes("```")) ? "~~~~" : "```";
    lines.push(`${fence}diff`, ...diff.lines, fence);
  }
  const more = when(diff.moreLines > 0, plural(diff.moreLines, "more line") + " not shown. ");
  lines.push(`${more}Full diff: ${code(diff.command ?? "")}`);
  return lines;
}

function caseFile(c: CaseFile): string[] {
  const lines = [
    `#### ${VERDICT_TEXT[c.verdict]} ${test(c.testId, true)}`,
    "",
    `- Suspected cause: ${c.category ? code(c.category) : "not recorded"}`,
    `- Flake rate before: ${beforeText(c)}`,
    `- Reruns after: ${afterText(c)}`,
    `- Confidence: ${c.confidence ?? "not recorded"}`,
    `- Attempts used: ${attemptsText(c)}`,
  ];
  if (c.diff) {
    lines.push(`- Branch: ${c.diff.branch ? code(c.diff.branch) : "not recorded"}`, `- Commit: ${commitText(c)}`, `- Fix kind: ${c.fixKind ?? "not recorded"}`);
  }
  if (c.regressionChecks.total > 0) lines.push(`- Re-checks: held ${c.regressionChecks.held} of ${c.regressionChecks.total}`);
  if (c.reason) lines.push(`- Last failure: ${code(c.reason)}${when(c.reasonText, " — " + code(c.reasonText ?? ""))}`);
  if (c.lowConfidence.length > 0) lines.push(`- **Low confidence:** ${c.lowConfidence.join("; ")}`);
  for (const a of c.attempts) {
    const error = when(a.error, " — " + code(a.error ?? ""));
    lines.push(`- Attempt ${a.attempt ?? "?"} at ${clockUtc(a.at)}: ${a.outcome} (${code(a.reason)})${error}`);
  }
  if (c.hypothesis) lines.push("", `> The Hunter's guess at the cause (written by the model): ${c.hypothesis.replace(/\n+/g, " ")}`);
  lines.push(...diffSection(c), "");
  return lines;
}

function watchLines(data: ReportData): string[] {
  const t = data.timeline;
  const lines = ["## The Watch", "", `- From ${clockUtc(t.start)} to ${clockUtc(t.end)} (${dateUtc(t.start)})`];
  if (t.firstFinding) {
    const last = t.lastFinding ?? t.firstFinding;
    lines.push(`- First finding ${clockUtc(t.firstFinding)} (${relativeTime(t.firstFinding, data.startedAt)}), last finding ${clockUtc(last)} (${relativeTime(last, data.startedAt)})`);
  } else {
    lines.push("- No flaky test was found during the watch.");
  }
  for (const s of t.quiet) lines.push(`- Quiet, nothing new found: ${clockUtc(s.from)} to ${clockUtc(s.to)}`);
  for (const s of t.dead) lines.push(`- ${s.label}: ${clockUtc(s.from)} to ${clockUtc(s.to)}`);
  lines.push("");
  return lines;
}

function needsLines(data: ReportData): string[] {
  const lines = ["## Needs you first", ""];
  if (data.needsYou.length === 0) lines.push("Nothing needs you this morning.", "");
  data.needsYou.forEach((item, i) => {
    lines.push(`${i + 1}. **${item.title}:** ${test(item.testId, true)}`, `   - Reason: ${code(item.reason)}`, `   - Next: ${item.nextStep}`);
    lines.push(`   - Command: ${item.command ? code(item.command) : "not recorded"}`, "");
  });
  return lines;
}

function logbookLines(data: ReportData): string[] {
  const lines = ["## The Logbook", ""];
  if (data.logbook.length === 0) lines.push("The logbook is empty: no events worth telling were recorded.", "");
  for (const entry of data.logbook) lines.push(`- ${relativeTime(entry.at, data.startedAt)} ${parts(entry.parts)}`);
  lines.push("", "### Case files", "");
  const shown = data.cases.filter((c) => c.verdict !== "ghost");
  if (data.counts.fixed === 0) lines.push("Nothing was fixed tonight.", "");
  if (shown.length === 0) lines.push("No case files: no test was confirmed flaky.", "");
  for (const c of shown) lines.push(...caseFile(c));
  return lines;
}

function ghostLines(data: ReportData): string[] {
  const lines = ["## Ghosts", ""];
  const found = data.cases.filter((c) => c.verdict === "ghost");
  if (found.length === 0) return [...lines, "No ghosts tonight: no test failed in normal rounds and then refused to fail again.", ""];
  for (const c of found) {
    const g = c.ghost;
    const order = g?.orderCheck ? code(g.orderCheck) : "not recorded";
    lines.push(
      `- ${test(c.testId, true)}: in normal rounds ${tally(g?.normalRounds ?? null)}; after a clean reset ${tally(g?.afterReset ?? null)}; extra reruns ${g?.adaptiveReruns ?? "not recorded"} passed; order check ${order}. Could not be reproduced, so it was not fixed.`
    );
  }
  lines.push("");
  return lines;
}

type Roles = [string, ReportData["honest"]["workers"]["hunter"]][];

function endedText(h: ReportData["honest"]): string {
  if (h.runFailed) return `**the run failed:** ${code(h.runFailed)}`;
  if (h.stopReason) return `stopped: ${code(h.stopReason)}`;
  return "no stop was recorded (still running when copied, or killed)";
}

function crashText(roles: Roles): string {
  if (roles.every(([, w]) => w.crashes === 0)) return "No crashes.";
  return roles.map(([role, w]) => `${role} ${w.crashes}${when(w.lastCrash, " (last: " + code(w.lastCrash ?? "") + ")")}`).join(", ");
}

function honestLines(data: ReportData): string[] {
  const h = data.honest;
  const roles = Object.entries(h.workers) as Roles;
  const counted = (lines: ReportData["honest"]["modelErrors"]): string => (lines.length === 0 ? "None recorded." : lines.map((m) => `${m.label}: ${m.count}`).join("; "));
  const resumes = h.resumes.length === 0 ? `None: the run ran in ${plural(h.sessions, "session")}.` : h.resumes.map((r) => `resumed ${clockUtc(r.to)} after ${code(r.label)}`).join("; ");
  const low = h.lowConfidence.length === 0 ? "None." : h.lowConfidence.map((l) => `${test(l.testId)}: ${l.why.join("; ")}`).join("; ");
  const partial = when(h.ignoredPartial, " (partial list: the verifier logs at most 5 names per check)");
  const ignored = h.ignoredByVerifier.length === 0 ? "None." : h.ignoredByVerifier.map((x) => test(x)).join(", ") + partial;
  const known = h.knownBroken.length === 0 ? "None." : h.knownBroken.map((x) => test(x)).join(", ");
  const planted = h.planted.length === 0 ? "No planted test appeared tonight." : h.planted.map((p) => `${test(p.testId)} ${VERDICT_TEXT[p.verdict]}`).join(", ");
  const held = h.regressions.length === 0 ? "no fix stopped holding" : "stopped holding: " + h.regressions.map((x) => test(x)).join(", ");
  const restarts = roles.every(([, w]) => w.restarts === 0) ? "None." : roles.map(([role, w]) => `${role} ${w.restarts}`).join(", ");
  const lines = [
    "## The night, honestly",
    "",
    `- How it ended: ${endedText(h)}`,
    `- Crashes: ${crashText(roles)}`,
    `- Restarts: ${restarts}`,
    `- Model errors: ${counted(h.modelErrors)}`,
    `- Infrastructure failures: ${counted(h.infrastructure)}`,
    `- Resumes: ${resumes}`,
    `- Spend: ${h.spend}`,
    `- Low-confidence fixes: ${low}`,
    `- Ignored by the verifier (flaky themselves): ${ignored}`,
    `- Known broken at baseline: ${known}`,
    `- Planted flakes: ${planted}`,
    `- Re-checks of fixes: ${plural(h.regressionChecks, "re-check")}; ${held}`,
  ];
  if (data.gaps.length > 0) lines.push("", "### Not recorded", "", ...data.gaps.map((gap) => `- ${gap}`));
  return lines;
}

function footerLines(data: ReportData): string[] {
  const nightShift = data.nightShiftCommit ? data.nightShiftCommit.slice(0, 12) + " (at report time)" : "not recorded";
  const model = data.fakeModel ? "fake model" : (data.model ?? "not recorded");
  const target = data.baseCommit?.slice(0, 12) ?? "not recorded";
  return [
    "",
    "---",
    "",
    `Run ${data.runId} · Night Shift commit ${nightShift} · target commit ${target} · model ${model} · generated ${clockUtc(data.generatedAt)}, ${dateUtc(data.generatedAt)}`,
    "",
    'How to read this report: see README.md, "Reading the results".',
    "",
  ];
}

export function renderMarkdown(data: ReportData): string {
  const out: string[] = [
    `# Night Shift · Morning report · ${data.runId}`,
    "",
    `${dateUtc(data.startedAt)} · model ${modelText(data)} · target ${data.targetName}`,
    "",
    `**${parts(data.headline).replace(/\*\*/g, "")}**`,
    "",
  ];
  if (data.hasPlanted) out.push(`_${PLANTED_DISCLOSURE}_`, "");
  if (!data.finished) out.push(`**Note:** this run had not stopped when its folder was copied (last event ${clockUtc(data.endedAt)}): it was still running or was killed. Counts are as of then.`, "");
  out.push(...watchLines(data), ...needsLines(data), ...logbookLines(data), ...ghostLines(data), ...honestLines(data), ...footerLines(data));
  return out.join("\n");
}
