import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ev, writeRunFixture } from "../testing/reportFixtures.js";
import { generateReport } from "./generateReport.js";
import { latestReportHtml, listRunIds, newestRunId, writeLatestReport } from "./latestReport.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ns-latest-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(runsRoot: string, runId: string, startedAt: string): void {
  writeRunFixture(runsRoot, { runId, run: { startedAt }, events: [ev(0, "run_started", `runId=${runId}`), ev(60, "run_stopped", "deadline_reached")] });
}

function generate(runsRoot: string, runId: string): ReturnType<typeof generateReport> {
  return generateReport({ runsRoot, runId, env: {}, nightShiftRoot: join(root, "night-shift"), tempRoot: root, now: new Date("2026-12-23T06:00:00Z") });
}

function redirectTarget(runsRoot: string): string | undefined {
  return /content="0; url=([^"]+)"/.exec(readFileSync(join(runsRoot, "latest-report.html"), "utf8"))?.[1];
}

describe("listRunIds and newestRunId", () => {
  it("orders runs by their recorded start, ignoring files and stray folders", () => {
    const runsRoot = join(root, "runs");
    run(runsRoot, "run-b", "2026-12-22T10:00:00.000Z");
    run(runsRoot, "run-a", "2026-12-22T12:00:00.000Z");
    mkdirSync(join(runsRoot, "not-a-run"));
    expect(listRunIds(runsRoot)).toEqual(["run-b", "run-a"]);
    expect(newestRunId(runsRoot)).toBe("run-a");
    expect(newestRunId(join(root, "missing"))).toBeNull();
  });
});

describe("runs/latest-report.html", () => {
  it("points at the newest run's report, even when an older run's report is made last", () => {
    const runsRoot = join(root, "runs");
    run(runsRoot, "run-20261222-100000", "2026-12-22T10:00:00.000Z");
    run(runsRoot, "run-20261222-160000", "2026-12-22T16:00:00.000Z");

    expect(generate(runsRoot, "run-20261222-100000").latestPath).toBe(join(runsRoot, "latest-report.html"));
    expect(redirectTarget(runsRoot)).toBe("run-20261222-100000/report/index.html"); // the only report so far

    generate(runsRoot, "run-20261222-160000");
    expect(redirectTarget(runsRoot)).toBe("run-20261222-160000/report/index.html");

    generate(runsRoot, "run-20261222-100000");
    expect(redirectTarget(runsRoot)).toBe("run-20261222-160000/report/index.html");
  });

  it("is a relative redirect with a fallback link, and nothing is written before any report exists", () => {
    const runsRoot = join(root, "runs");
    run(runsRoot, "run-1", "2026-12-22T10:00:00.000Z");
    expect(writeLatestReport(runsRoot)).toBeNull();
    const html = latestReportHtml("run-1");
    expect(html).toContain('<meta http-equiv="refresh" content="0; url=run-1/report/index.html">');
    expect(html).toContain('<a href="run-1/report/index.html">');
    expect(html).not.toMatch(/https?:|file:|="\//);
  });
});

describe("the report's file:// URL", () => {
  it("is absolute and percent-encoded for paths with spaces and #, and leads back to the file", () => {
    const runsRoot = join(root, "my runs #1", "runs");
    run(runsRoot, "run-1", "2026-12-22T10:00:00.000Z");
    const result = generate(runsRoot, "run-1");
    expect(result.htmlPath).toBe(join(runsRoot, "run-1", "report", "index.html"));
    expect(result.reportUrl.startsWith("file:///")).toBe(true);
    expect(result.reportUrl).toContain("/my%20runs%20%231/runs/run-1/report/index.html");
    expect(result.reportUrl).not.toMatch(/\s|#/);
    expect(fileURLToPath(result.reportUrl)).toBe(result.htmlPath);
  });
});
