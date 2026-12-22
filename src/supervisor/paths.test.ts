import { describe, expect, it } from "vitest";
import { runPathsFor } from "./paths.js";

describe("runPathsFor", () => {
  const config = { runsRoot: "/ns/runs", workRoot: "/ns/.work", appSubdir: "backend" };

  it("derives every path from config and runId consistently, all absolute", () => {
    const paths = runPathsFor(config, "run-1");
    expect(paths.runDir).toBe("/ns/runs/run-1");
    expect(paths.eventsPath).toBe("/ns/runs/run-1/events.jsonl");
    expect(paths.queueDbPath).toBe("/ns/runs/run-1/queue.sqlite");
    expect(paths.hunterTallyDbPath).toBe("/ns/runs/run-1/hunter-tallies.sqlite");
    expect(paths.spendLedgerPath).toBe("/ns/runs/run-1/spend.jsonl");
    expect(paths.hunterWorktreePath).toBe("/ns/.work/hunter");
    expect(paths.fixerWorktreePath).toBe("/ns/.work/fixer");
    expect(paths.hunterAppPath).toBe("/ns/.work/hunter/backend");
    expect(paths.fixerAppPath).toBe("/ns/.work/fixer/backend");
  });

  it("regression: refuses a relative workRoot or runsRoot instead of producing a relative worker cwd", () => {
    expect(() => runPathsFor({ ...config, workRoot: ".work" }, "run-1")).toThrow(/workRoot must be absolute/);
    expect(() => runPathsFor({ ...config, runsRoot: "runs" }, "run-1")).toThrow(/runsRoot must be absolute/);
  });

  it("two different run ids never share a run-scoped path", () => {
    const a = runPathsFor(config, "run-a");
    const b = runPathsFor(config, "run-b");
    expect(a.queueDbPath).not.toBe(b.queueDbPath);
    expect(a.eventsPath).not.toBe(b.eventsPath);
    // worktree paths are per-role, not per-run: both roles' isolation already keeps them separate
    expect(a.hunterWorktreePath).toBe(b.hunterWorktreePath);
  });

  it("derives appPath from a non-default TARGET_APP_SUBDIR, with the worktree root unaffected", () => {
    const paths = runPathsFor({ ...config, appSubdir: "application" }, "run-1");
    expect(paths.hunterWorktreePath).toBe("/ns/.work/hunter");
    expect(paths.fixerWorktreePath).toBe("/ns/.work/fixer");
    expect(paths.hunterAppPath).toBe("/ns/.work/hunter/application");
    expect(paths.fixerAppPath).toBe("/ns/.work/fixer/application");
  });
});
