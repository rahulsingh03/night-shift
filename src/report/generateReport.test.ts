import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addFixBranch, ev, FIXTURE_START, initTargetRepo, writeRunFixture, type FixtureEvent } from "../testing/reportFixtures.js";
import { generateReport, ReportError, type GenerateResult } from "./generateReport.js";

const CART = "Tests\\Feature\\Http\\CartTest::it totals the cart";
const PLANTED = "Tests\\Flaky\\TimeFlakeTest::it stamps a receipt";
const GHOST = "Tests\\Feature\\Domain\\OrderTest::it creates the order";
const GONE = "Tests\\Feature\\Domain\\GoneTest::it was fixed on a deleted branch";
const NOCHANGE = "Tests\\Feature\\Domain\\StockTest::it warms the stock";
const NASTY = `Tests\\Feature\\EscTest::it handles <b>&"quotes"' </script><img src=x onerror=alert(1)>`;

// eslint-disable-next-line sonarjs/no-hardcoded-passwords -- fake secret: the tests check it is redacted
const PASSWORD = "PlantedPa55word!";
const API_KEY = "sk-plantedkey1234567890abcd";
const WEBHOOK = "https://discord.com/api/webhooks/42/planted-hook-token";

const ACCEPTED = "ok=true reason=none isolated=50/50 fullSuite=10/10 targetPassed=10/10 targetRuns=[passed] ignoredFlaky=0 [] knownBroken=0 excluded=[]";

let root: string;
let runsRoot: string;
let repo: string;
let home: string;
let nightShiftRoot: string;

function ts(minutes: number): string {
  return new Date(Date.parse(FIXTURE_START) + minutes * 60_000).toISOString();
}

function confirmed(minute: number, testId: string, failed: number, category: string, hypothesis = ""): FixtureEvent {
  const guess = hypothesis ? "\n[hypothesis] " + hypothesis : "";
  return ev(
    minute,
    "confirmed_flaky",
    `state=confirmed_flaky flakeRate=${failed / 10} category=${category} notes=[measured] flakeRate=${failed / 10} failed=${failed} of 10 runs after reset; afterReset passed=${10 - failed} failed=${failed}${guess}`,
    testId,
    "hunter"
  );
}

function startEvents(): FixtureEvent[] {
  return [
    ev(0, "run_started", "runId=r model=openai:gpt-4o-mini fakeModel=false maxUsd=3 deadlineAt=x"),
    ev(0, "config_resolved", `targetRepoPath=${repo} appSubdir=backend targetAdapter=auto model=openai:gpt-4o-mini dbPassword=[redacted] workRoot=${nightShiftRoot}/.work`),
    ev(0, "round_template", `role=hunter cwd=${nightShiftRoot}/.work/hunter/backend command=${nightShiftRoot}/.work/hunter/backend/vendor/bin/pest --log-junit x`),
  ];
}

function report(runId: string, extra: { outDir?: string; env?: NodeJS.ProcessEnv } = {}): GenerateResult & { html: string; md: string; json: string } {
  const result = generateReport({ runsRoot, runId, env: extra.env ?? {}, nightShiftRoot, now: new Date("2026-12-23T06:00:00Z"), home, tempRoot: join(root, "tmp"), ...(extra.outDir ? { outDir: extra.outDir } : {}) });
  return { ...result, html: readFileSync(result.htmlPath, "utf8"), md: readFileSync(result.markdownPath, "utf8"), json: readFileSync(result.jsonPath, "utf8") };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ns-report-"));
  runsRoot = join(root, "night-shift", "runs");
  nightShiftRoot = join(root, "night-shift");
  home = join(root, "home");
  repo = join(home, "programs", "drop2");
  mkdirSync(runsRoot, { recursive: true });
  mkdirSync(join(root, "tmp"));
  initTargetRepo(repo, { "backend/tests/Feature/Http/CartTest.php": "<?php\nit('totals the cart', fn () => expect(1)->toBe(1));\n", "backend/app/Cart.php": "<?php\n" });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("a normal run", () => {
  beforeEach(() => {
    addFixBranch(repo, "nightshift/fix-cart", {
      "backend/tests/Feature/Http/CartTest.php": `<?php\n// fixed: freeze time\n$token = '${API_KEY}';\nit('totals the cart', fn () => expect(2)->toBe(2));\n`,
      "backend/.env.testing": `DB_PASSWORD=${PASSWORD}\n`,
      "backend/phpunit.nightshift.xml": "<phpunit/>\n",
    });
    addFixBranch(repo, "nightshift/fix-nochange", { "backend/.env.testing": `DB_PASSWORD=${PASSWORD}\n`, "backend/phpunit.nightshift.xml": "<phpunit/>\n" });
    writeRunFixture(runsRoot, {
      runId: "run-normal",
      run: { targetRepoPath: repo },
      events: [
        ...startEvents(),
        ev(5, "flake_classified", "verdict=flaky afterReset passed=6 failed=4 notRun=0 beforeReset passed=7 failed=3 reset=done", CART, "hunter"),
        confirmed(5, CART, 4, "race", "Two requests race on the cart total."),
        ev(6, "claimed", "attempt 1/3", CART),
        ev(6, "branch_created", "nightshift/fix-cart", CART),
        ev(9, "verified", ACCEPTED, CART),
        ev(9, "fixed", "", CART),
        confirmed(10, PLANTED, 2, "time"),
        ev(11, "claimed", "attempt 1/3", PLANTED),
        ev(12, "verified", "ok=false reason=isolated_run_failed isolated=3/4 fullSuite=0/0 targetPassed=0/0 targetRuns=[] ignoredFlaky=0 [] knownBroken=0 excluded=[] detail=isolated run 4/50 failed: see https://ci.example.com/log\nat tests/Flaky/TimeFlakeTest.php:12", PLANTED),
        ev(13, "claimed", "attempt 2/3", PLANTED),
        ev(14, "model_no_final_response", "attempt=2/3 truncated=false reason=empty_response finish=stop turn=8 The model returned nothing.", PLANTED),
        ev(15, "claimed", "attempt 3/3", PLANTED),
        ev(16, "verified", "ok=false reason=isolated_run_failed isolated=0/1 fullSuite=0/0 targetPassed=0/0 targetRuns=[] ignoredFlaky=0 [] knownBroken=0 excluded=[] detail=isolated run 1/50 failed: Failed asserting that false is true.", PLANTED),
        ev(16, "needs_human", `attempt=3/3 reason=isolated_run_failed isolated=0/1; error text in the verified event at ${ts(16)}`, PLANTED),
        ev(20, "marked_unstable_environment", "afterReset passed=50 failed=0 notRun=0 beforeReset passed=13 failed=1 reset=done adaptiveReruns=50/50 orderCheck seeds=700000,700001 passed=5 failed=0 notRun=0 failingSeeds=none", GHOST, "hunter"),
        confirmed(25, GONE, 3, "order"),
        ev(26, "branch_created", "nightshift/fix-gone", GONE),
        ev(28, "verified", ACCEPTED, GONE),
        ev(28, "fixed", "", GONE),
        confirmed(29, NOCHANGE, 1, "order"),
        ev(29, "branch_created", "nightshift/fix-nochange", NOCHANGE),
        ev(30, "verified", ACCEPTED, NOCHANGE),
        ev(30, "fixed", "", NOCHANGE),
        ev(31, "worker_crashed", `role=hunter exitCode=1 signal=null lastError=Error: connect failed password=${PASSWORD} key ${API_KEY} posting to ${WEBHOOK} log ${home}/notes/private.txt`),
        ev(31, "worker_restarted", "role=hunter restartCount=1 backoffMs=1000"),
        ev(45, "status", "phase=soak last 15m: rounds=100 cycles=10 newFindings=0 sinceLastFinding=15m", null, "hunter"),
        ev(60, "status", "phase=soak last 15m: rounds=100 cycles=10 newFindings=0 sinceLastFinding=30m", null, "hunter"),
        ev(360, "run_stopped", "deadline_reached"),
      ],
      queue: [
        { testId: CART, state: "fixed", attempts: 1, flakeRate: 0.4, category: "race" },
        { testId: PLANTED, state: "needs_human", attempts: 3, flakeRate: 0.2, category: "time" },
        { testId: GHOST, state: "unstable_environment" },
        { testId: GONE, state: "fixed", attempts: 1, flakeRate: 0.3, category: "order" },
        { testId: NOCHANGE, state: "fixed", attempts: 1, flakeRate: 0.1, category: "order" },
        { testId: "Tests\\Unit\\QuietTest::it never failed", state: "candidate" },
      ],
      spend: [
        { model: "openai:gpt-4o-mini", usd: 0.12, priced: true },
        { model: "openai:gpt-4o-mini", usd: 0.3, priced: true },
      ],
    });
  });

  it("counts only what the files record and builds the headline from it", () => {
    const { data } = report("run-normal");
    expect(data.counts).toMatchObject({ found: 4, fixed: 3, fixedWithoutCode: 1, leftForYou: 1, ghosts: 1, waiting: 0 });
    expect(data.finished).toBe(true);
    const sentence = data.headline.map((p) => ("t" in p && p.t) || ("fig" in p && p.fig) || "").join("");
    expect(sentence).toBe("While you slept, Night Shift watched drop2 for 6 h 0 m, found 4 flaky tests, fixed 3 (1 with no code change), and left 1 for you.");
    expect(data.honest.spend).toBe("spent $0.42 of $3.00");
  });

  it("builds case files from real counts, git diffs and honest gaps", () => {
    const { data } = report("run-normal");
    const cart = data.cases.find((c) => c.testId === CART)!;
    expect(cart).toMatchObject({ verdict: "fixed", category: "race", before: { failed: 4, runs: 10 }, attemptsUsed: 1, fixKind: "test-only" });
    expect(cart.after).toEqual({ isolated: { failed: 0, runs: 50 }, inFullSuite: { failed: 0, runs: 10 } });
    expect(cart.confidence).toContain("0 failures in 60 runs");
    expect(cart.confidence).toContain("under 5%");
    expect(cart.hypothesis).toBe("Two requests race on the cart total.");
    expect(cart.diff?.status).toBe("shown");
    expect(cart.diff?.files).toEqual(["backend/tests/Feature/Http/CartTest.php"]);
    expect(cart.diff?.omittedGenerated).toEqual(["backend/.env.testing", "backend/phpunit.nightshift.xml"]);
    expect(cart.diff?.lines.some((line) => line.startsWith("+// fixed: freeze time"))).toBe(true);

    expect(data.cases.find((c) => c.testId === GONE)?.diff?.status).toBe("branch_missing");
    expect(data.cases.find((c) => c.testId === NOCHANGE)?.fixKind).toBe("no code change");

    const planted = data.cases.find((c) => c.testId === PLANTED)!;
    expect(planted).toMatchObject({ planted: true, verdict: "needs_human", reason: "isolated_run_failed", reasonText: "isolated run 1/50 failed: Failed asserting that false is true.", attemptsUsed: 3 });
    expect(planted.attempts.map((a) => a.outcome)).toEqual(["rejected", "no_answer", "rejected"]);

    const ghost = data.cases.find((c) => c.testId === GHOST)!;
    expect(ghost.ghost).toMatchObject({ normalRounds: { failed: 1, runs: 14 }, afterReset: { failed: 0, runs: 50 }, adaptiveReruns: "50/50" });
  });

  it("puts real tests before planted ones in Needs you first, with a copyable command", () => {
    const { data } = report("run-normal");
    expect(data.needsYou.map((n) => n.testId)).toEqual([NOCHANGE, PLANTED]);
    expect(data.needsYou[1]!.command).toBe("cd 'backend' && vendor/bin/pest --filter 'it stamps a receipt'");
    expect(data.needsYou[0]!.command).toMatch(/^git show [0-9a-f]{12}$/);
  });

  it("marks findings, fixes, crashes and quiet stretches on the timeline", () => {
    const { data } = report("run-normal");
    expect(new Set(data.timeline.ticks.map((t) => t.kind))).toEqual(new Set(["finding", "fix", "needs", "ghost", "crash"]));
    expect(data.timeline.quiet).toEqual([{ from: ts(30), to: ts(60), label: "quiet, nothing new found" }]);
    expect(data.timeline.firstFinding).toBe(ts(5));
    expect(data.timeline.lastFinding).toBe(ts(29));
  });

  it("labels planted tests everywhere and says which branch no longer exists", () => {
    const { html, md } = report("run-normal");
    expect(html).toContain("were planted by the team on purpose");
    expect(html).toContain('TimeFlakeTest::it stamps a receipt</code><span class="planted">planted by the team</span>');
    expect(md).toContain("`TimeFlakeTest::it stamps a receipt` (planted by the team)");
    expect(html).toContain("<code>nightshift/fix-gone</code> no longer exists in the target repo");
    expect(md).toContain("no longer exists, so its diff cannot be shown");
    expect(html).toContain("left out (Night Shift's generated files)");
  });

  it("never writes a planted password, key, webhook URL or home path into any output", () => {
    const env = { NIGHTSHIFT_DB_PASSWORD: PASSWORD, OPENAI_API_KEY: API_KEY, DISCORD_WEBHOOK_URL: WEBHOOK };
    const { html, md, json } = report("run-normal", { env });
    for (const output of [html, md, json]) {
      for (const secret of [PASSWORD, API_KEY, "planted-hook-token", "discord.com/api/webhooks", home, repo, root]) expect(output).not.toContain(secret);
    }
    expect(html).toContain("[redacted]");
    // Even with no env to match against, the patterns catch the same secrets.
    const bare = report("run-normal", { env: {} });
    for (const output of [bare.html, bare.md, bare.json]) {
      for (const secret of [PASSWORD, API_KEY, "planted-hook-token", home]) expect(output).not.toContain(secret);
    }
  });

  it("requests nothing from outside the file", () => {
    const { html } = report("run-normal");
    const compact = html.replace(/\s/g, "");
    expect(compact).not.toMatch(/(?:src|href|action|poster|data)=["']?(?:https?:)?\/\//i);
    expect(html).not.toMatch(/@import/i);
    expect(compact).not.toMatch(/url\(["']?(?:https?:)?\/\//i);
    expect(html).not.toMatch(/<link\b|<iframe\b|<img\b/i);
    // No server needed: no absolute or file: asset URLs either, only page anchors and relative links.
    expect(compact).not.toMatch(/(?:src|href)=["']?(?:\/|file:)/i);
    expect(html).toContain('href="../../../README.md"');
  });

  it("puts tabindex only on interactive elements, and uses Number.parseFloat/parseInt/isNaN in its script", () => {
    const { html } = report("run-normal");
    expect(html).toContain('<pre class="diff"'); // the run has a diff, so the case is really exercised
    for (const match of html.matchAll(/<([a-z][a-z0-9-]*)\b[^>]*\btabindex=/gi)) {
      expect(["a", "button", "input", "select", "textarea", "summary"]).toContain(match[1]!.toLowerCase());
    }
    expect(html).not.toMatch(/(?<![\w.])(?:parseFloat|parseInt|isNaN|isFinite)\(/);
  });

  it("reads a copy: the run folder is unchanged and the temp copy is removed", () => {
    const before = readdirSync(join(runsRoot, "run-normal")).sort();
    const out = join(root, "out");
    report("run-normal", { outDir: out });
    expect(readdirSync(join(runsRoot, "run-normal")).sort()).toEqual(before);
    expect(readdirSync(join(root, "tmp"))).toEqual([]);
    expect(readdirSync(out).sort()).toEqual(["morning-report.json", "morning-report.md", "report"]);
    expect(readdirSync(join(out, "report"))).toEqual(["index.html"]);
    expect(readFileSync(join(out, "report", "index.html"), "utf8")).toContain('href="../../night-shift/README.md"');
  });
});

describe("a run with zero findings", () => {
  it("renders the honest empty states", () => {
    writeRunFixture(runsRoot, {
      runId: "run-zero",
      run: { targetRepoPath: repo, fakeModel: true, model: null },
      events: [...startEvents(), ev(15, "status", "phase=hunting last 15m: rounds=10 newFindings=0", null, "hunter"), ev(360, "run_stopped", "deadline_reached")],
      queue: [{ testId: "Tests\\Unit\\FineTest::it passes", state: "candidate" }],
    });
    const { data, html, md } = report("run-zero");
    expect(data.counts).toMatchObject({ found: 0, fixed: 0, leftForYou: 0 });
    expect(data.cases).toEqual([]);
    expect(html).toContain("found no flaky tests");
    expect(html).toContain("Nothing needs you this morning.");
    expect(html).toContain("Nothing was fixed tonight.");
    expect(html).toContain("No crashes.");
    expect(html).toContain("No ghosts tonight");
    expect(html).toContain("No flaky test was found during the watch.");
    expect(data.honest.spend).toBe("$0.00: fake model, no model calls (budget $3.00)");
    expect(data.hasPlanted).toBe(false);
    expect(html).not.toContain('class="disclosure"');
    expect(md).toContain("Nothing was fixed tonight.");
  });
});

describe("a run with only failures", () => {
  it("shows every failure, its reason and the unknown spend", () => {
    const broken = "Tests\\Feature\\BrokenTest::it always fails";
    writeRunFixture(runsRoot, {
      runId: "run-fail",
      run: { targetRepoPath: repo, model: "openrouter:qwen/x" },
      events: [
        ...startEvents(),
        confirmed(5, CART, 5, "race"),
        ev(6, "claimed", "attempt 1/3", CART),
        ev(8, "verified", "ok=false reason=target_errored isolated=50/50 fullSuite=1/2 targetPassed=1/2 targetRuns=[error>error] detail=target errored twice: SQLSTATE[HY000] [2002] Connection refused", CART),
        ev(8, "needs_human", `attempt=1/3 reason=target_errored; error text in the verified event at ${ts(8)}`, CART),
        ev(9, "marked_broken", "always failed; report only", broken, "hunter"),
        ev(10, "worker_crashed", "role=fixer exitCode=1 signal=null lastError=Error: boom"),
        ev(10, "worker_restarted", "role=fixer restartCount=1 backoffMs=1000"),
        ev(11, "infrastructure_failure", "attempt not used, task back in the queue (database); attempt=1/3 reason=infrastructure_failure", CART),
        ev(120, "run_stopped", "spend_cap_reached"),
      ],
      queue: [
        { testId: CART, state: "needs_human", attempts: 1, flakeRate: 0.5, category: "race" },
        { testId: broken, state: "broken" },
      ],
      spend: [{ model: "openrouter:qwen/x", usd: 0, priced: false }],
    });
    const { data, html } = report("run-fail");
    expect(data.counts).toMatchObject({ found: 1, fixed: 0, leftForYou: 1, broken: 1 });
    expect(data.needsYou.map((n) => n.title)).toEqual(["Gave up after 1 attempt", "Fails every time"]);
    expect(data.needsYou[0]!.reason).toBe("target_errored: target errored twice: SQLSTATE[HY000] [2002] Connection refused");
    expect(data.honest.spend).toBe("spend unknown: no price for openrouter:qwen/x (budget $3.00; 1 model calls recorded)");
    expect(data.honest.workers.fixer).toMatchObject({ crashes: 1, restarts: 1 });
    expect(data.honest.infrastructure).toEqual(expect.arrayContaining([{ label: "infrastructure failure", count: 1 }, { label: "target errored twice", count: 1 }]));
    expect(html).toContain("Nothing was fixed tonight.");
    expect(html).toContain("? spend unknown: no price for openrouter:qwen/x");
    expect(html).toContain("1 crash");
  });
});

describe("a run with a crash and a resume", () => {
  it("shows the dead window, the resume mark and the fix after it", () => {
    addFixBranch(repo, "nightshift/fix-cart", { "backend/app/Cart.php": "<?php\n// lock the total\n", "backend/tests/Feature/Http/CartTest.php": "<?php\n// and wait for it\n" });
    writeRunFixture(runsRoot, {
      runId: "run-resume",
      run: { targetRepoPath: repo, activeSeconds: 2 * 3600 },
      events: [
        ...startEvents(),
        confirmed(5, CART, 3, "race"),
        ev(20, "worker_crashed", "role=hunter exitCode=null signal=SIGKILL lastError=no stderr captured"),
        ev(21, "worker_restarted", "role=hunter restartCount=1 backoffMs=1000"),
        ev(30, "heartbeat", "alive", null, "hunter"),
        ev(90, "run_resumed", "runId=r model=openai:gpt-4o-mini remainingHours=4.5 previousStop=none recorded"),
        ev(91, "claimed", "attempt 1/3", CART),
        ev(91, "branch_created", "nightshift/fix-cart", CART),
        ev(95, "verified", ACCEPTED, CART),
        ev(95, "fixed", "", CART),
        ev(180, "run_stopped", "deadline_reached"),
      ],
      queue: [{ testId: CART, state: "fixed", attempts: 1, flakeRate: 0.3, category: "race" }],
    });
    const { data, html, md } = report("run-resume");
    expect(data.finished).toBe(true);
    expect(data.honest.sessions).toBe(2);
    expect(data.honest.resumes).toEqual([{ from: ts(30), to: ts(90), label: "none" }]);
    expect(data.timeline.dead).toHaveLength(1);
    expect(data.timeline.ticks.map((t) => t.kind)).toEqual(["finding", "crash", "crash", "resume", "fix"]);
    expect(data.cases[0]!.fixKind).toBe("both");
    expect(html).toContain('class="resume-label"');
    expect(html).toContain("1 crash");
    expect(md).toContain("stopped, no process running");
  });
});

describe("escaping", () => {
  it("escapes test names and diffs, and keeps </script> inside the embedded JSON", () => {
    addFixBranch(repo, "nightshift/fix-esc", { "backend/tests/Feature/EscTest.php": "<?php\n// </script><script>alert(1)</script> <!-- & 'x' \"y\"\n" });
    writeRunFixture(runsRoot, {
      runId: "run-esc",
      run: { targetRepoPath: repo },
      events: [...startEvents(), confirmed(5, NASTY, 2, "time"), ev(6, "branch_created", "nightshift/fix-esc", NASTY), ev(9, "verified", ACCEPTED, NASTY), ev(9, "fixed", "", NASTY), ev(60, "run_stopped", "deadline_reached")],
    });
    const { html, md } = report("run-esc");
    expect(html.split("</script>")).toHaveLength(4); // the theme boot script, the JSON and the page script: nothing else closes one
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>&");
    expect(html).toContain("&lt;b&gt;&amp;&quot;quotes&quot;&#39;");
    expect(html).toContain("&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    const json = /<script type="application\/json" id="report-data">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    expect(json).not.toContain("<");
    const parsed = JSON.parse(json) as { cases: { testId: string; diff: { lines: string[] } }[] };
    expect(parsed.cases[0]!.testId).toBe(NASTY);
    expect(parsed.cases[0]!.diff.lines.join("\n")).toContain("</script><script>alert(1)</script>");
    expect(md).toContain(NASTY.split("::")[1]!.slice(0, 10));
  });
});

describe("missing data", () => {
  it("renders an empty run folder without errors, saying what is not recorded", () => {
    mkdirSync(join(runsRoot, "run-empty"));
    const { data, html, md } = report("run-empty");
    expect(data.cases).toEqual([]);
    expect(data.gaps.join(" ")).toContain("events.jsonl is missing or empty");
    expect(data.gaps.join(" ")).toContain("run.json is missing");
    expect(html).toContain("not recorded");
    expect(md).toContain("# Night Shift");
  });

  it("skips a line cut short by a kill and survives a missing queue", () => {
    writeRunFixture(runsRoot, { runId: "run-cut", run: { targetRepoPath: repo, activeSeconds: undefined }, events: [...startEvents(), confirmed(5, CART, 2, "race")], rawEventLines: ['{"timestamp":"2026-12-22T16:'] });
    const { data, html } = report("run-cut", { outDir: join(root, "out-cut") });
    expect(data.counts.found).toBe(1);
    expect(data.finished).toBe(false);
    expect(html).toContain("watch time not recorded");
    expect(html).toContain("had not stopped when its folder was copied");
  });

  it("refuses to write into a run that is still running, and rejects odd run ids", () => {
    writeRunFixture(runsRoot, { runId: "run-live", run: { status: "running" }, events: [] });
    expect(() => report("run-live")).toThrow(ReportError);
    expect(() => report("run-live")).toThrow(/still running/);
    expect(report("run-live", { outDir: join(root, "elsewhere") }).html).toContain("Night Shift");
    expect(() => report("../run-live")).toThrow(/not a run id/);
    expect(() => report("run-nope")).toThrow(/No run folder/);
  });
});
