import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRunDir, runIdProblem, runPathsFor } from "./paths.js";

describe("run ids from outside", () => {
  it("accepts the ids Night Shift makes and refuses anything that could be a path", () => {
    for (const ok of ["run-20261222-161000", "run-1", "r.2_b"]) expect(runIdProblem(ok)).toBeNull();
    for (const bad of ["", "..", "../x", "a/b", "a\\b", "/etc", "C:\\x", ".env", "a..b", "%2e%2e", "run\u0000", "run 1", "a".repeat(129)]) {
      expect(runIdProblem(bad)).toMatch(/is not a run id/);
    }
  });

  it("resolves to a folder directly inside the runs folder, and refuses a symlink out or a relative root", () => {
    const root = mkdtempSync(join(tmpdir(), "nightshift-rundir-"));
    try {
      const runsRoot = join(root, "runs");
      mkdirSync(join(runsRoot, "run-1"), { recursive: true });
      mkdirSync(join(root, "elsewhere"));
      symlinkSync(join(root, "elsewhere"), join(runsRoot, "out"));
      symlinkSync(join(runsRoot, "run-1"), join(runsRoot, "alias"));
      expect(resolveRunDir(runsRoot, "run-1")).toBe(join(runsRoot, "run-1"));
      expect(resolveRunDir(runsRoot, "not-yet")).toBe(join(runsRoot, "not-yet")); // a run that doesn't exist yet is fine
      expect(resolveRunDir(runsRoot, "alias")).toBe(join(runsRoot, "alias")); // a link that stays inside is fine
      expect(() => resolveRunDir(runsRoot, "out")).toThrow(/leads outside the runs folder/);
      expect(() => resolveRunDir(runsRoot, "../elsewhere")).toThrow(/is not a run id/);
      expect(() => resolveRunDir("runs", "run-1")).toThrow(/must be an absolute path/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runPathsFor refuses an id that is not a run id", () => {
    expect(() => runPathsFor({ runsRoot: "/r", workRoot: "/w", appSubdir: "backend" }, "../x")).toThrow(/is not a run id/);
  });
});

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
