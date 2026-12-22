import { clockUtc, dateUtc, isPlanted, percent, PLANTED_DISCLOSURE, PLANTED_LABEL, plural, relativeTime, shortTestName } from "./format.js";
import { REPORT_CSS, REPORT_JS, THEME_BOOT_JS } from "./htmlAssets.js";
import type { AttemptRecord, CaseFile, DiffView, LogEntry, Part, ReportData, Span, Tally, Tick, Verdict } from "./reportData.js";

/** Escapes text for HTML content and quoted attribute values alike. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const esc = escapeHtml;

/**
 * JSON safe inside <script type="application/json">: no `<`, `>` or `&` survives, so a diff holding
 * `</script>` or `<!--` cannot end the element early; U+2028/2029 are escaped for old parsers.
 */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const NOT_RECORDED = `<span class="nr">not recorded</span>`;

/** `text` when `condition` holds, else nothing: keeps optional fragments out of nested templates. */
function when(condition: unknown, text: string): string {
  return condition ? text : "";
}

function code(text: string): string {
  return `<code>${esc(text)}</code>`;
}

function plantedTag(testId: string): string {
  return when(isPlanted(testId), `<span class="planted">${PLANTED_LABEL}</span>`);
}

function testName(testId: string, full = false): string {
  const shown = full ? testId : shortTestName(testId);
  return `<code class="test" title="${esc(testId)}">${esc(shown)}</code>${plantedTag(testId)}`;
}

function partHtml(part: Part): string {
  if ("test" in part) return testName(part.test);
  if ("fig" in part) return `<em class="fig">${esc(part.fig)}</em>`;
  if ("mono" in part) return code(part.mono);
  return esc(part.t);
}

function parts(list: readonly Part[]): string {
  return list.map(partHtml).join("");
}

function list(items: readonly string[]): string {
  const rows = items.map((item) => `<li>${item}</li>`).join("");
  return `<ul>${rows}</ul>`;
}

const VERDICTS: Record<Verdict, { glyph: string; label: string; cls: string; lamp: "flicker" | "steady" | null }> = {
  fixed: { glyph: "\u2713", label: "fixed", cls: "b-fixed", lamp: "steady" },
  needs_human: { glyph: "!", label: "needs you", cls: "b-needs", lamp: "flicker" },
  regressed: { glyph: "\u21ba", label: "fix stopped holding", cls: "b-needs", lamp: "flicker" },
  broken: { glyph: "\u2715", label: "broken, fails every time", cls: "b-needs", lamp: null },
  ghost: { glyph: "\u25cc", label: "ghost: could not reproduce", cls: "b-ghost", lamp: null },
  waiting: { glyph: "\u2026", label: "still flaky, in the queue", cls: "b-wait", lamp: "flicker" },
};

function badge(verdict: Verdict): string {
  const v = VERDICTS[verdict];
  const lamp = v.lamp ? `<span class="lamp ${v.lamp}" aria-hidden="true"></span>` : `<span aria-hidden="true">${v.glyph}</span>`;
  return `<span class="badge ${v.cls}">${lamp}${esc(v.label)}</span>`;
}

function tally(t: Tally | null, suffix = ""): string {
  if (!t) return NOT_RECORDED;
  const share = when(t.runs > 0, ` (${percent(t.failed / Math.max(1, t.runs))})`);
  return `failed ${t.failed} of ${t.runs}${suffix}${share}`;
}

function copyButton(command: string, what: string): string {
  return `<button type="button" class="copy" data-copy="${esc(command)}" aria-label="Copy ${esc(what)}"><span class="label">Copy</span></button>`;
}

function commandRow(command: string, what: string): string {
  return `<div class="cmd"><code>${esc(command)}</code>${copyButton(command, what)}</div>`;
}

function section(id: string, num: string, title: string, body: string, note = ""): string {
  const noteHtml = when(note, `<p class="sec-note">${note}</p>`);
  return `<section id="${id}" aria-labelledby="${id}-h"><div class="sec-head"><span class="sec-num" aria-hidden="true">${num}</span><h2 id="${id}-h">${esc(title)}</h2></div>${noteHtml}${body}</section>`;
}

function modelText(data: ReportData): string {
  if (data.fakeModel) return "fake model (no calls)";
  return data.model ?? "not recorded";
}

// ---------- masthead ----------

function masthead(data: ReportData): string {
  const meta = [
    `<li>run <b>${esc(data.runId)}</b></li>`,
    `<li><b>${esc(dateUtc(data.startedAt))}</b></li>`,
    `<li>model <b>${esc(modelText(data))}</b></li>`,
    `<li>target <b>${esc(data.targetName)}</b></li>`,
  ].join("");
  const lastEvent = `${clockUtc(data.endedAt)}, ${dateUtc(data.endedAt)}`;
  const unfinished = when(
    !data.finished,
    `<p class="status-note"><span aria-hidden="true">\u26a0 </span>This run had not stopped when its folder was copied (last event ${esc(lastEvent)}): it was still running or was killed. Counts are as of then.</p>`
  );
  const disclosure = when(data.hasPlanted, `<p class="disclosure">${esc(PLANTED_DISCLOSURE)}</p>`);
  return `<header class="masthead"><div class="wrap">
<div class="mast-top"><p class="kicker">Night Shift \u00b7 Morning Report</p>
<div class="theme-toggle" role="group" aria-label="Colour theme"><button type="button" data-theme-choice="night" aria-pressed="true">Night</button><span aria-hidden="true">|</span><button type="button" data-theme-choice="morning" aria-pressed="false">Morning</button></div></div>
<ul class="meta">${meta}</ul>
<h1 class="headline">${parts(data.headline)}</h1>
${disclosure}
${unfinished}
</div></header>`;
}

// ---------- the watch ----------

function position(iso: string, start: string, end: string): number {
  const span = Date.parse(end) - Date.parse(start);
  if (Number.isNaN(span) || span <= 0) return 0;
  return Math.min(100, Math.max(0, ((Date.parse(iso) - Date.parse(start)) / span) * 100));
}

function pct(value: number): string {
  return `${value.toFixed(3)}%`;
}

function tickButton(tick: Tick, index: number, data: ReportData, caseIds: ReadonlyMap<string, string>): string {
  const left = pct(position(tick.at, data.timeline.start, data.timeline.end));
  const when_ = `${clockUtc(tick.at)} (${relativeTime(tick.at, data.startedAt)})`;
  let who = "";
  if (tick.testId) who = isPlanted(tick.testId) ? `, ${tick.testId} (${PLANTED_LABEL})` : `, ${tick.testId}`;
  const label = `${when_}: ${tick.label}${who}`;
  const caseId = tick.testId ? caseIds.get(tick.testId) : undefined;
  const opens = when(caseId, ` data-open-case="${caseId ?? ""}"`);
  const resumeLabel = when(tick.kind === "resume", `<span class="resume-label" style="left:${left}" aria-hidden="true">resumed</span>`);
  const glyph = tick.kind === "finding" ? "g g-finding tickmark" : `g g-${tick.kind}`;
  return `${resumeLabel}<button type="button" class="tick" style="left:${left}" data-tick="${index}" data-when="${esc(when_)}" aria-label="${esc(label)}"${opens}><span class="${glyph}" aria-hidden="true"></span></button>`;
}

function spanBox(s: Span, start: string, end: string): { left: number; width: number } {
  const left = position(s.from, start, end);
  return { left, width: Math.max(0.4, position(s.to, start, end) - left) };
}

function spanText(s: Span): string {
  return `${s.label}: ${clockUtc(s.from)} to ${clockUtc(s.to)}`;
}

function spanDiv(s: Span, cls: string, start: string, end: string): string {
  const box = spanBox(s, start, end);
  return `<div class="${cls}" style="left:${pct(box.left)};width:${pct(box.width)}" title="${esc(spanText(s))}"></div>`;
}

function laneLabel(s: Span, start: string, end: string): string {
  const box = spanBox(s, start, end);
  let text = "";
  if (box.width >= 14) text = s.label;
  else if (box.width >= 5) text = s.label.startsWith("quiet") ? "quiet" : "stopped";
  const full = text === s.label ? "" : s.label;
  return `<span class="lane-label" style="left:${pct(box.left)};width:${pct(box.width)}">${esc(text)}<span class="sr-only">${esc(full)}</span></span>`;
}

const LEGEND = [
  `<li><span class="g g-finding" aria-hidden="true"></span>found flaky</li>`,
  `<li><span class="g g-fix" aria-hidden="true"></span>fixed</li>`,
  `<li><span class="g g-needs" aria-hidden="true"></span>left for you</li>`,
  `<li><span class="g g-ghost" aria-hidden="true"></span>could not reproduce</li>`,
  `<li><span class="g g-crash" aria-hidden="true"></span>crash or restart</li>`,
  `<li><span class="g g-resume" aria-hidden="true"></span>resumed</li>`,
  `<li><span class="swatch swatch-quiet" aria-hidden="true"></span>quiet, nothing new found</li>`,
  `<li><span class="swatch swatch-dead" aria-hidden="true"></span>stopped, no process</li>`,
].join("");

function findingMarks(data: ReportData): string {
  const t = data.timeline;
  if (!t.firstFinding) return "No flaky test was found during the watch.";
  const last = t.lastFinding ?? t.firstFinding;
  const first = `<span class="mono">${esc(clockUtc(t.firstFinding))}</span> (${esc(relativeTime(t.firstFinding, data.startedAt))})`;
  const lastHtml = `<span class="mono">${esc(clockUtc(last))}</span> (${esc(relativeTime(last, data.startedAt))})`;
  return `First finding ${first} \u00b7 last finding ${lastHtml}`;
}

function watch(data: ReportData): string {
  const t = data.timeline;
  const caseIds = new Map(data.cases.map((c) => [c.testId, c.id] as const));
  const quiet = t.quiet.map((s) => spanDiv(s, "span-quiet", t.start, t.end)).join("");
  const dead = t.dead.map((s) => spanDiv(s, "span-dead", t.start, t.end)).join("");
  const lane = [...t.quiet, ...t.dead].map((s) => laneLabel(s, t.start, t.end)).join("");
  const ticks = t.ticks.map((tick, i) => tickButton(tick, i, data, caseIds)).join("");
  const spans = [...t.quiet, ...t.dead].map((s) => `${s.label}, ${clockUtc(s.from)} to ${clockUtc(s.to)}`);
  const shaded = when(spans.length > 0, ` Shaded stretches: ${spans.join("; ")}.`);
  const summary = `${plural(t.ticks.length, "event")} on the timeline from ${clockUtc(t.start)} to ${clockUtc(t.end)}; each is a button with its time and test.${shaded}`;
  const endWord = data.finished ? "dawn" : "when copied";
  const body = `<div class="watch">
<p class="sr-only">${esc(summary)}</p>
<div class="bar">${quiet}${dead}${ticks}<div class="tip" id="watch-tip" role="tooltip" hidden></div></div>
<div class="lane" aria-hidden="true">${lane}</div>
<div class="bar-ends"><span>dusk \u00b7 ${esc(clockUtc(t.start))}</span><span>${esc(clockUtc(t.end))} \u00b7 ${endWord}</span></div>
<p class="marks">${findingMarks(data)}</p>
<ul class="legend">${LEGEND}</ul>
</div>`;
  const note = t.ticks.length === 0 ? "Nothing happened on the timeline: no findings, fixes, crashes or resumes were recorded." : "";
  return section("watch", "I", "The Watch", body, note);
}

// ---------- needs you ----------

function needItem(item: ReportData["needsYou"][number]): string {
  const command = item.command
    ? commandRow(item.command, `command for ${shortTestName(item.testId)}`)
    : `<p class="need-next">Command: ${NOT_RECORDED} (the run's test command is not one this report can rebuild).</p>`;
  return `<li><div><h3 class="need-title">${esc(item.title)}</h3>
<p class="need-test">${testName(item.testId, true)} <a class="case-link" href="#${item.caseId}" data-open-case="${item.caseId}">case file</a></p>
<p class="need-reason"><span class="sr-only">Reason: </span><code>${esc(item.reason)}</code></p>
<p class="need-next"><strong>Next:</strong> ${esc(item.nextStep)}</p>
${command}</div></li>`;
}

function needsYou(data: ReportData): string {
  if (data.needsYou.length === 0) return section("needs", "II", "Needs you first", `<p class="empty">Nothing needs you this morning.</p>`);
  const items = data.needsYou.map(needItem).join("");
  const candidates = data.cases.filter((c) => c.group === "needs" || c.fixKind === "no code change").length;
  const more = candidates - data.needsYou.length;
  const moreText = `${plural(more, "more item")} in the logbook under \u201cNeeds you\u201d.`;
  const note = when(more > 0, `<p class="sec-note">${moreText}</p>`);
  return section("needs", "II", "Needs you first", `<ol class="needs">${items}</ol>${note}`);
}

// ---------- case files ----------

function meterRow(label: string, cls: string, failed: number, runs: number, extra: string): string {
  const width = runs > 0 ? ((failed / runs) * 100).toFixed(1) : "0.0";
  return `<div class="meter-row"><span class="meter-label">${label}</span><span class="meter-bar" aria-hidden="true"><span class="meter-fill ${cls}" style="width:${width}%"></span></span><span class="meter-count">failed ${failed} of ${runs}${esc(extra)}</span></div>`;
}

function meter(c: CaseFile): string {
  if (!c.before || !c.after) return "";
  const full = c.after.inFullSuite;
  const afterRuns = c.after.isolated.runs + (full?.runs ?? 0);
  const afterFailed = c.after.isolated.failed + (full?.failed ?? 0);
  const split = full ? ` (${c.after.isolated.runs} alone, ${full.runs} in full suites)` : "";
  const before = meterRow("before", "before", c.before.failed, c.before.runs, "");
  const after = meterRow("after", "after", afterFailed, afterRuns, split);
  return `<div class="meter" role="group" aria-label="Measured failure share before and after the fix">\n${before}\n${after}\n</div>`;
}

const OUTCOME_TEXT: Record<AttemptRecord["outcome"], string> = {
  accepted: "accepted",
  rejected: "rejected",
  no_answer: "no final answer from the model",
  infrastructure: "infrastructure failure",
};

function attemptLine(a: AttemptRecord): string {
  const diff = when(a.diffFile, ` \u00b7 diff saved as ${code(a.diffFile ?? "")}`);
  const error = when(a.error, ` \u2014 ${code(a.error ?? "")}`);
  return `<li>Attempt ${esc(a.attempt ?? "?")} \u00b7 <span class="mono">${esc(clockUtc(a.at))}</span> \u00b7 ${esc(OUTCOME_TEXT[a.outcome])}: ${code(a.reason)}${error}${diff}</li>`;
}

function diffLineClass(line: string): string {
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ")) return " meta";
  if (line.startsWith("@@")) return " hunk";
  if (line.startsWith("+")) return " add";
  if (line.startsWith("-")) return " del";
  return "";
}

function diffLines(lines: readonly string[]): string {
  return lines.map((line) => `<span class="l${diffLineClass(line)}">${esc(line) || " "}</span>`).join("");
}

function missingDiffText(diff: DiffView): string {
  if (diff.status === "branch_missing") return `The fix branch ${code(diff.branch ?? "")} no longer exists in the target repo, so its diff cannot be shown.`;
  if (diff.status === "no_branch_recorded") return "No fix branch was recorded for this test, so there is no diff to show.";
  if (diff.status === "git_unavailable") return "The target repo could not be read when this report was made, so the diff is not shown.";
  return `git could not read commit ${code(diff.commit ?? "")}, so the diff is not shown.`;
}

const WARN_ICON = `<span aria-hidden="true">\u26a0 </span>`;

function diffBlock(diff: DiffView | null): string {
  if (!diff) return "";
  if (diff.status !== "shown") return `<div class="diff-block"><p class="diff-missing">${WARN_ICON}${missingDiffText(diff)}</p></div>`;
  const generated = diff.omittedGenerated.map(code).join(", ");
  const omitted = when(diff.omittedGenerated.length > 0, ` \u00b7 left out (Night Shift's generated files): ${generated}`);
  const files = diff.files.length > 0 ? diff.files.map(code).join(", ") : "none";
  const command = diff.command ?? "";
  const lines = diffLines(diff.lines);
  const body =
    diff.lines.length > 0
      ? `<pre class="diff" tabindex="0" aria-label="Diff of the fix"><code>${lines}</code></pre>`
      : `<p class="diff-missing">${WARN_ICON}This commit changes no code: only Night Shift's generated files, listed above.</p>`;
  const more = when(diff.moreLines > 0, `${plural(diff.moreLines, "more line")} not shown. `);
  const shortCommit = (diff.commit ?? "").slice(0, 12);
  return `<div class="diff-block"><p class="diff-meta">Commit ${code(shortCommit)} \u00b7 files: ${files}${omitted}</p>
${body}
<div class="diff-more">${more}Full diff:${commandRow(command, "git show command")}</div>
<p class="diff-print">Diff: run ${code(command)} in the target repo.</p></div>`;
}

function dlRow(term: string, value: string): string {
  return `<dt>${esc(term)}</dt><dd>${value}</dd>`;
}

function beforeText(c: CaseFile): string {
  if (!c.before) return NOT_RECORDED;
  const normal = when(c.normalRounds, `; ${tally(c.normalRounds)} in normal rounds`);
  return `${tally(c.before)} after a clean reset${normal}`;
}

function afterText(c: CaseFile): string {
  if (!c.after) return c.verdict === "fixed" ? NOT_RECORDED : "no fix was accepted";
  const full = when(c.after.inFullSuite, `; ${tally(c.after.inFullSuite, " in full random-order suites")}`);
  return `${tally(c.after.isolated, " alone")}${full}`;
}

function attemptsText(c: CaseFile): string {
  if (c.attemptsUsed === null) return NOT_RECORDED;
  return String(c.attemptsUsed) + when(c.maxAttempts, " of " + String(c.maxAttempts));
}

function commitText(diff: DiffView): string {
  if (diff.commit) return code(diff.commit.slice(0, 12));
  if (diff.status === "branch_missing") return `<span class="warn">branch no longer exists</span>`;
  return NOT_RECORDED;
}

function fixKindText(c: CaseFile): string {
  if (!c.fixKind) return NOT_RECORDED;
  if (c.fixKind === "no code change") return `<span class="warn">\u26a0 no code change</span>`;
  return esc(c.fixKind);
}

function caseRows(c: CaseFile): string[] {
  const rows = [
    dlRow("Verdict", badge(c.verdict)),
    dlRow("Suspected cause", c.category ? code(c.category) : NOT_RECORDED),
    dlRow("Flake rate before", beforeText(c)),
    dlRow("Reruns after", afterText(c)),
    dlRow("Confidence", c.confidence ? esc(c.confidence) : NOT_RECORDED),
    dlRow("Attempts used", attemptsText(c)),
  ];
  if (c.diff) {
    rows.push(dlRow("Branch", c.diff.branch ? code(c.diff.branch) : NOT_RECORDED));
    rows.push(dlRow("Commit", commitText(c.diff)));
    rows.push(dlRow("Fix kind", fixKindText(c)));
  }
  if (c.regressionChecks.total > 0) rows.push(dlRow("Re-checks", `held ${c.regressionChecks.held} of ${c.regressionChecks.total}`));
  if (c.reason) rows.push(dlRow("Last failure", code(c.reason) + when(c.reasonText, " \u2014 " + code(c.reasonText ?? ""))));
  if (c.lowConfidence.length > 0) rows.push(dlRow("Low confidence", `<span class="warn">${c.lowConfidence.map(esc).join("; ")}</span>`));
  return rows;
}

function caseFile(c: CaseFile, printOpen: boolean): string {
  const hypothesis = when(
    c.hypothesis,
    `<blockquote class="hyp"><span class="hyp-label">The Hunter's guess at the cause (written by the model, as logged)</span><p>${esc(c.hypothesis ?? "")}</p></blockquote>`
  );
  const attemptItems = c.attempts.map(attemptLine).join("");
  const attempts = when(c.attempts.length > 0, `<ol class="attempts">${attemptItems}</ol>`);
  const label = `Case file: ${shortTestName(c.testId)}`;
  const ghosted = c.verdict === "ghost" ? " ghosted" : "";
  return `<div class="case${ghosted}" id="${c.id}" role="region" aria-label="${esc(label)}" hidden data-print="${printOpen ? "open" : "closed"}">
<div class="case-head">${badge(c.verdict)} ${testName(c.testId, true)}</div>
${meter(c)}
<dl>${caseRows(c).join("")}</dl>
${hypothesis}${attempts}${diffBlock(c.diff)}
</div>`;
}

// ---------- logbook ----------

const GLYPH_FOR_KIND: Record<string, string> = {
  fix: "fix",
  needs: "needs",
  ghost: "ghost",
  finding: "finding",
  crash: "crash",
  resume: "resume",
  attempt: "attempt",
  start: "start",
  stop: "stop",
  system: "system",
};

function logEntry(entry: LogEntry, data: ReportData, caseById: ReadonlyMap<string, CaseFile>): string {
  const c = entry.caseId ? caseById.get(entry.caseId) : undefined;
  const holds = Boolean(c && entry.holdsCase);
  const printOpen = Boolean(c && holds && (c.group === "fixed" || c.group === "needs"));
  let inline = "";
  let below = "";
  let lead = "";
  if (c && holds) {
    lead = `${badge(c.verdict)} `;
    below = `<button type="button" class="expander" aria-expanded="false" aria-controls="${c.id}"><span class="chev" aria-hidden="true">\u25b8</span><span class="label">Open case file</span></button>${caseFile(c, printOpen)}`;
  } else if (c) {
    inline = ` <a class="case-link" href="#${c.id}" data-open-case="${c.id}">case file \u2193</a>`;
  }
  const glyph = GLYPH_FOR_KIND[entry.kind] ?? "system";
  return `<li class="entry" data-group="${entry.group}" data-print="${printOpen ? "show" : "hide"}">
<span class="rt">${esc(relativeTime(entry.at, data.startedAt))}</span><span class="rail"><span class="g g-${glyph}" aria-hidden="true"></span></span>
<div class="body"><p>${lead}${parts(entry.parts)}${inline}</p>${below}</div></li>`;
}

function logbook(data: ReportData): string {
  const caseById = new Map(data.cases.map((c) => [c.id, c] as const));
  const count = (group: string): number => data.logbook.filter((e) => e.group === group).length;
  const chips = [
    ["all", "All", data.logbook.length],
    ["fixed", "Fixed", count("fixed")],
    ["needs", "Needs you", count("needs")],
    ["ghost", "Ghosts", count("ghost")],
    ["system", "System", count("system")],
  ] as const;
  const chipHtml = chips.map(([key, label, n]) => `<button type="button" data-filter="${key}" aria-pressed="${key === "all"}">${esc(label)}<span class="n">${n}</span></button>`).join("");
  const entries = data.logbook.map((entry) => logEntry(entry, data, caseById)).join("");
  const nothingFixed = when(data.counts.fixed === 0, `<p class="empty">Nothing was fixed tonight.</p>`);
  const filled = `<div class="chips" role="group" aria-label="Filter the logbook">${chipHtml}</div>
<ol class="log">${entries}</ol>
<p class="empty" id="log-empty" hidden>No entries of this kind tonight.</p>
<p class="print-only">Printed: only fixed and needs-you case files. The full logbook is in the HTML report.</p>`;
  const body = data.logbook.length === 0 ? `<p class="empty">The logbook is empty: no events worth telling were recorded.</p>` : filled;
  return section("logbook", "III", "The Logbook", nothingFixed + body, "Times are since the watch began (T+hours:minutes). Rounds and heartbeats are left out; they are in events.jsonl.");
}

// ---------- ghosts ----------

function ghostWhy(c: CaseFile): string {
  const g = c.ghost;
  const normal = g?.normalRounds ? `${g.normalRounds.failed} of ${g.normalRounds.runs}` : "some";
  const reset = g?.afterReset ? `not once in ${g.afterReset.runs} runs` : "not";
  const order = g?.orderCheck ? ", nor in the seeded full-suite orders" : "";
  return `It failed ${normal} times in normal rounds, but ${reset} after resetting the database and Redis${order}. Either something outside the test caused those failures (state left behind by another test, machine load), or it flakes too rarely for these runs to catch. Night Shift does not try to fix what it cannot reproduce.`;
}

function ghostCard(c: CaseFile): string {
  const g = c.ghost;
  const reruns = g?.adaptiveReruns ? `${code(g.adaptiveReruns)} passed` : NOT_RECORDED;
  const order = g?.orderCheck ? code(g.orderCheck) : NOT_RECORDED;
  return `<article class="ghost-card" id="ghost-${c.id}"><h3>${badge("ghost")} ${testName(c.testId, true)}</h3>
<dl><dt>In normal rounds</dt><dd>${tally(g?.normalRounds ?? null)}</dd>
<dt>After a clean reset</dt><dd>${tally(g?.afterReset ?? null)}</dd>
<dt>Extra reruns</dt><dd>${reruns}</dd>
<dt>Order check</dt><dd>${order}</dd></dl>
<p class="ghost-why">${esc(ghostWhy(c))}</p></article>`;
}

function ghosts(data: ReportData): string {
  const found = data.cases.filter((c) => c.verdict === "ghost");
  if (found.length === 0) return section("ghosts", "IV", "Ghosts", `<p class="empty">No ghosts tonight: no test failed in normal rounds and then refused to fail again.</p>`);
  const cards = found.map(ghostCard).join("");
  return section("ghosts", "IV", "Ghosts", `<div class="ghost-list">${cards}</div>`, `${plural(found.length, "test")} failed in normal rounds but could not be reproduced.`);
}

// ---------- the night, honestly ----------

type Roles = [string, ReportData["honest"]["workers"]["hunter"]][];

function crashesText(roles: Roles): string {
  const crashes = roles.reduce((sum, [, w]) => sum + w.crashes, 0);
  if (crashes === 0) return `<span class="ok">\u2713</span> No crashes.`;
  const lines = roles
    .filter(([, w]) => w.crashes > 0)
    .map(([role, w]) => {
      const last = when(w.lastCrash, ` \u2014 last: ${code(w.lastCrash ?? "")}`);
      return `${esc(role)}: ${w.crashes}${last}`;
    });
  return `<span class="warn">\u26a0 ${plural(crashes, "crash", "crashes")}</span>${list(lines)}`;
}

function endedText(h: ReportData["honest"]): string {
  if (h.runFailed) return `<span class="warn">\u26a0 The run failed: ${code(h.runFailed)}</span>`;
  if (h.stopReason) return `Stopped: ${code(h.stopReason)}`;
  return `<span class="warn">No stop was recorded (still running when copied, or killed).</span>`;
}

function countList(lines: ReportData["honest"]["modelErrors"]): string {
  if (lines.length === 0) return "None recorded.";
  return list(lines.map((m) => `${esc(m.label)}: ${m.count}`));
}

function resumesText(h: ReportData["honest"]): string {
  if (h.resumes.length === 0) return `None: the run ran in ${plural(h.sessions, "session")}.`;
  return list(h.resumes.map((r) => `resumed ${esc(clockUtc(r.to))} after ${code(r.label)}; no process from ${esc(clockUtc(r.from))}`));
}

function ignoredText(h: ReportData["honest"]): string {
  if (h.ignoredByVerifier.length === 0) return "None.";
  const partial = when(h.ignoredPartial, " The list is partial: the verifier logs at most 5 names per check.");
  const note = `These had a failure history of their own, so their failures were not held against another test's fix.${partial}`;
  return `${list(h.ignoredByVerifier.map((t) => testName(t)))}<p class="sec-note" style="margin:4px 0 0">${note}</p>`;
}

function recheckText(h: ReportData["honest"]): string {
  const outcome = h.regressions.length === 0 ? "no fix stopped holding" : `stopped holding: ${h.regressions.map((t) => testName(t)).join(", ")}`;
  return `${plural(h.regressionChecks, "re-check")}; ${outcome}.`;
}

function honest(data: ReportData): string {
  const h = data.honest;
  const roles = Object.entries(h.workers) as Roles;
  const restarts = roles.filter(([, w]) => w.restarts > 0).map(([role, w]) => `${esc(role)}: ${w.restarts}`);
  const lowConfidence = h.lowConfidence.map((l) => `${testName(l.testId)}: ${l.why.map(esc).join("; ")}`);
  const planted = h.planted.map((p) => `${testName(p.testId)} ${badge(p.verdict)}`);
  const rows = [
    dlRow("How it ended", endedText(h)),
    dlRow("Crashes", crashesText(roles)),
    dlRow("Restarts", restarts.length === 0 ? "None." : restarts.join(", ")),
    dlRow("Model errors", countList(h.modelErrors)),
    dlRow("Infrastructure failures", countList(h.infrastructure)),
    dlRow("Resumes", resumesText(h)),
    dlRow("Spend", h.spendKnown ? esc(h.spend) : `<span class="warn">? ${esc(h.spend)}</span>`),
    dlRow("Low-confidence fixes", lowConfidence.length === 0 ? "None." : list(lowConfidence)),
    dlRow("Ignored by the verifier", ignoredText(h)),
    dlRow("Known broken at baseline", h.knownBroken.length === 0 ? "None." : list(h.knownBroken.map((t) => testName(t)))),
    dlRow("Planted flakes", planted.length === 0 ? "No planted test appeared tonight." : list(planted)),
    dlRow("Re-checks of fixes", recheckText(h)),
  ];
  if (data.gaps.length > 0) rows.push(dlRow("Not recorded", list(data.gaps.map(esc))));
  return section("honest", "V", "The night, honestly", `<dl class="honest">${rows.join("")}</dl>`);
}

// ---------- footer and page ----------

function footer(data: ReportData, readmeHref: string | null): string {
  const row = (term: string, value: string | null): string => dlRow(term, value === null ? NOT_RECORDED : esc(value));
  const nightShift = data.nightShiftCommit ? `${data.nightShiftCommit.slice(0, 12)} (at report time)` : null;
  const rows = [
    row("Run", data.runId),
    row("Night Shift commit", nightShift),
    row("Target commit", data.baseCommit ? data.baseCommit.slice(0, 12) : null),
    row("Model", data.fakeModel ? "fake model (no calls)" : data.model),
    row("Generated", `${clockUtc(data.generatedAt)}, ${dateUtc(data.generatedAt)}`),
  ].join("\n");
  const readmeText = "README, \u201cReading the results\u201d";
  const readme = readmeHref === null ? `${readmeText} (README.md in the Night Shift folder)` : `<a href="${esc(readmeHref)}">${readmeText}</a>`;
  return `<footer><div class="wrap"><dl>
${rows}
</dl><p>How to read this report: ${readme}.</p></div></footer>`;
}

export interface RenderHtmlOptions {
  /** Relative link from the report to Night Shift's README (never an http URL); null names it without a link. */
  readonly readmeHref: string | null;
}

export function renderHtml(data: ReportData, options: RenderHtmlOptions): string {
  const title = `Night Shift \u00b7 Morning report \u00b7 ${data.runId}`;
  return `<!doctype html>
<html lang="en" data-theme="night">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<meta name="referrer" content="no-referrer">
<title>${esc(title)}</title>
<script>${THEME_BOOT_JS}</script>
<style>${REPORT_CSS}</style>
</head>
<body>
<a class="skip" href="#needs">Skip to what needs you</a>
${masthead(data)}
<main class="wrap">
${watch(data)}
${needsYou(data)}
${logbook(data)}
${ghosts(data)}
${honest(data)}
</main>
${footer(data, options.readmeHref)}
<div id="live" class="sr-only" aria-live="polite"></div>
<script type="application/json" id="report-data">${jsonForScript(data)}</script>
<script>${REPORT_JS}</script>
</body>
</html>
`;
}
