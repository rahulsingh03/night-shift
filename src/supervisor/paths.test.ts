import { describe, expect, it } from "vitest";
import { runPathsFor } from "./paths.js";

describe("runPathsFor", () => {
  const config = { runsRoot: "runs", workRoot: ".work", appSubdir: "backend" };

  it("derives every path from config and runId consistently", () => {
    const paths = runPathsFor(config, "run-1");
    expect(paths.runDir).toBe("runs/run-1");
    expect(paths.eventsPath).toBe("runs/run-1/events.jsonl");
    expect(paths.queueDbPath).toBe("runs/run-1/queue.sqlite");
    expect(paths.hunterTallyDbPath).toBe("runs/run-1/hunter-tallies.sqlite");
    expect(paths.spendLedgerPath).toBe("runs/run-1/spend.jsonl");
    expect(paths.hunterWorktreePath).toBe(".work/hunter");
    expect(paths.fixerWorktreePath).toBe(".work/fixer");
    expect(paths.hunterAppPath).toBe(".work/hunter/backend");
    expect(paths.fixerAppPath).toBe(".work/fixer/backend");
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
    const customConfig = { runsRoot: "runs", workRoot: ".work", appSubdir: "application" };
    const paths = runPathsFor(customConfig, "run-1");
    // the worktree root itself never moves: only appPath (worktree + subdir) changes
    expect(paths.hunterWorktreePath).toBe(".work/hunter");
    expect(paths.fixerWorktreePath).toBe(".work/fixer");
    expect(paths.hunterAppPath).toBe(".work/hunter/application");
    expect(paths.fixerAppPath).toBe(".work/fixer/application");
  });
});
