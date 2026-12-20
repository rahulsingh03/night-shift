import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventLog } from "./EventLog.js";

/** The log file does not exist until the first write; treat that as zero lines, not an error. */
function readLines(path: string): unknown[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

describe("EventLog", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-events-"));
    path = join(dir, "run-1", "events.jsonl");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it("creates the run directory and appends one JSON line per event, in order", () => {
    const log = new EventLog(path, "hunter");
    log.write({ agent: "hunter", task: "t1", type: "round_started", detail: "seed=42" });
    log.write({ agent: "hunter", task: "t1", type: "round_finished", detail: "9 pass, 1 fail" });

    const lines = readLines(path) as Array<Record<string, unknown>>;
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ agent: "hunter", task: "t1", type: "round_started", detail: "seed=42" });
    expect(lines[1]).toMatchObject({ type: "round_finished" });
    expect(typeof lines[0]?.timestamp).toBe("string");
    expect(new Date(lines[0]!.timestamp as string).toISOString()).toBe(lines[0]!.timestamp);
  });

  it("forRun writes to <runsRoot>/<runId>/events.jsonl, matching the brief's layout", () => {
    const log = EventLog.forRun("run-42", "hunter", { runsRoot: join(dir, "runs") });
    log.write({ agent: "hunter", task: null, type: "run_started", detail: "seed=1" });

    const expectedPath = join(dir, "runs", "run-42", "events.jsonl");
    expect(readLines(expectedPath)).toHaveLength(1);
  });

  it("stamps events with an injected clock as ISO-8601 UTC", () => {
    const fixed = new Date("2026-03-05T12:34:56.000Z");
    const log = new EventLog(path, "fixer", { clock: () => fixed });
    log.write({ agent: "fixer", task: null, type: "claimed", detail: "test-1" });

    const [line] = readLines(path) as Array<Record<string, unknown>>;
    expect(line?.timestamp).toBe("2026-03-05T12:34:56.000Z");
  });

  it("truncates an overlong detail instead of writing full suite output into the log", () => {
    const log = new EventLog(path, "hunter");
    const huge = "x".repeat(5_000);
    log.write({ agent: "hunter", task: "t1", type: "failure_output", detail: huge });

    const [line] = readLines(path) as Array<Record<string, unknown>>;
    const detail = line?.detail as string;
    expect(detail.length).toBeLessThan(5_000);
    expect(detail).toContain("truncated");
  });

  it("writes a heartbeat on the configured interval while started, and stops cleanly", () => {
    vi.useFakeTimers();
    const log = new EventLog(path, "hunter", { heartbeatMs: 60_000 });
    log.startHeartbeat();

    vi.advanceTimersByTime(59_000);
    expect(readLines(path)).toHaveLength(0);

    vi.advanceTimersByTime(2_000);
    let lines = readLines(path) as Array<Record<string, unknown>>;
    expect(lines).toHaveLength(1);
    expect(lines[0]?.type).toBe("heartbeat");

    log.stopHeartbeat();
    vi.advanceTimersByTime(120_000);
    lines = readLines(path) as Array<Record<string, unknown>>;
    expect(lines).toHaveLength(1); // no more heartbeats after stop
  });

  it("starting the heartbeat twice does not double the interval", () => {
    vi.useFakeTimers();
    const log = new EventLog(path, "hunter", { heartbeatMs: 60_000 });
    log.startHeartbeat();
    log.startHeartbeat();

    vi.advanceTimersByTime(60_000);
    expect(readLines(path)).toHaveLength(1);
    log.stopHeartbeat();
  });
});
