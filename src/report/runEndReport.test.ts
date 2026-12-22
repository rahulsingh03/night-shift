import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../events/EventLog.js";
import { readEventLines } from "../events/readEvents.js";
import { ev, writeRunFixture } from "../testing/reportFixtures.js";
import { reportAtRunEnd } from "./runEndReport.js";

let root: string;
let runsRoot: string;
let savedExitCode: typeof process.exitCode;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ns-runend-"));
  runsRoot = join(root, "runs");
  savedExitCode = process.exitCode;
  // The run is still "running" in run.json while its supervisor ends it.
  writeRunFixture(runsRoot, { runId: "run-1", run: { status: "running" }, events: [ev(0, "run_started", "runId=run-1"), ev(60, "run_stopped", "deadline_reached")] });
});

afterEach(() => {
  process.exitCode = savedExitCode;
  rmSync(root, { recursive: true, force: true });
});

function options(generate?: Parameters<typeof reportAtRunEnd>[0]["generate"]): Parameters<typeof reportAtRunEnd>[0] {
  const events = EventLog.forRun("run-1", "supervisor", { runsRoot });
  return { runsRoot, runId: "run-1", env: {}, nightShiftRoot: join(root, "night-shift"), workRoot: join(root, ".work"), events, ...(generate ? { generate } : {}) };
}

describe("reportAtRunEnd", () => {
  it("writes the report and logs report_ready with its file:// URL in events.jsonl and night-shift.log", () => {
    const result = reportAtRunEnd(options());
    expect(result.ok).toBe(true);
    expect(existsSync(join(runsRoot, "run-1", "report", "index.html"))).toBe(true);
    expect(existsSync(join(runsRoot, "latest-report.html"))).toBe(true);
    const ready = readEventLines(join(runsRoot, "run-1", "events.jsonl")).find((e) => e.type === "report_ready");
    expect(ready?.detail).toMatch(/^path=file:\/\/\/.*\/runs\/run-1\/report\/index\.html$/);
    expect(readFileSync(join(runsRoot, "night-shift.log"), "utf8")).toContain("run=run-1 report_ready path=file:///");
  });

  it.each([undefined, 0, 1])("a failed report only logs report_failed and leaves the exit code (%s) unchanged", (code) => {
    process.exitCode = code;
    const result = reportAtRunEnd(
      options(() => {
        throw new Error(`disk full writing ${join(root, "runs")}\nsecond line`);
      })
    );
    expect(result).toMatchObject({ ok: false });
    expect(process.exitCode).toBe(code);
    const events = readEventLines(join(runsRoot, "run-1", "events.jsonl"));
    expect(events.filter((e) => e.type === "report_ready")).toEqual([]);
    const failed = events.filter((e) => e.type === "report_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.detail.startsWith("reason=disk full writing ")).toBe(true);
    expect(failed[0]!.detail).not.toContain("second line");
    expect(readFileSync(join(runsRoot, "night-shift.log"), "utf8")).toContain("run=run-1 report_failed reason=disk full");
  });

  it("does not throw even when the event log cannot be written", () => {
    const broken = { write: () => {
      throw new Error("read-only file system");
    } };
    const result = reportAtRunEnd({ ...options(() => { throw new Error("boom"); }), events: broken });
    expect(result).toEqual({ ok: false, reason: "boom" });
  });
});
