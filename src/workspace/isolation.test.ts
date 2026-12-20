import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createWorktree,
  removeWorktree,
  resolvePinnedCommit,
  setupIsolatedWorkspaces,
  worktreeEnv,
  writeEnvTesting,
  type IsolationOptions,
} from "./isolation.js";

// Test-only helper for a fixture repo; same PATH-by-design reasoning as isolation.ts's runGit.
function git(args: readonly string[], cwd: string): string {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A throwaway repo standing in for Drop, with one commit, so tests never touch a real checkout. */
function createFixtureRepo(root: string): string {
  const repoPath = join(root, "fixture-drop");
  git(["init", "-q", repoPath], root);
  writeFileSync(join(repoPath, "README.md"), "fixture drop repo\n", "utf8");
  git(["add", "."], repoPath);
  git(["-c", "user.email=test@nightshift.local", "-c", "user.name=Night Shift Test", "commit", "-q", "-m", "initial"], repoPath);
  return repoPath;
}

describe("workspace isolation", () => {
  let root: string;
  let targetRepoPath: string;
  let options: IsolationOptions;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-isolation-"));
    targetRepoPath = createFixtureRepo(root);
    options = {
      targetRepoPath,
      workRoot: join(root, ".work"),
      baseCommit: resolvePinnedCommit(targetRepoPath),
      dbPrefix: "nightshift_test_",
      cachePrefix: "nightshift_cache_",
      redisPrefix: "nightshift:",
      queuePrefix: "nightshift_queue_",
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("builds distinct, non-overlapping env values for hunter and fixer", () => {
    const hunterEnv = worktreeEnv("hunter", options);
    const fixerEnv = worktreeEnv("fixer", options);

    expect(hunterEnv.dbDatabase).not.toBe(fixerEnv.dbDatabase);
    expect(hunterEnv.redisDb).not.toBe(fixerEnv.redisDb);
    expect(hunterEnv.cachePrefix).not.toBe(fixerEnv.cachePrefix);
    expect(hunterEnv.redisKeyPrefix).not.toBe(fixerEnv.redisKeyPrefix);
    expect(hunterEnv.queueName).not.toBe(fixerEnv.queueName);
  });

  it("creates each role's worktree checked out at the pinned base commit", () => {
    const handles = setupIsolatedWorkspaces(options);
    expect(handles).toHaveLength(2);

    for (const handle of handles) {
      const head = git(["rev-parse", "HEAD"], handle.path);
      expect(head).toBe(options.baseCommit);
    }
  });

  it("writes a role-specific .env.testing inside each worktree", () => {
    const handles = setupIsolatedWorkspaces(options);
    for (const handle of handles) {
      const contents = readFileSync(join(handle.path, ".env.testing"), "utf8");
      expect(contents).toContain(`DB_DATABASE=${handle.env.dbDatabase}`);
      expect(contents).toContain(`REDIS_DB=${handle.env.redisDb}`);
      expect(contents).toContain(`CACHE_PREFIX=${handle.env.cachePrefix}`);
      expect(contents).toContain(`QUEUE_CONNECTION=${handle.env.queueName}`);
    }

    const [hunter, fixer] = handles;
    const hunterEnvFile = readFileSync(join(hunter!.path, ".env.testing"), "utf8");
    const fixerEnvFile = readFileSync(join(fixer!.path, ".env.testing"), "utf8");
    expect(hunterEnvFile).not.toBe(fixerEnvFile);
  });

  it("isolates filesystem state: a write in one worktree never appears in the other or the origin repo", () => {
    const handles = setupIsolatedWorkspaces(options);
    const [hunter, fixer] = handles;

    // Simulate two test runs "at the same time" writing their own scratch file.
    writeFileSync(join(hunter!.path, "scratch.txt"), "hunter was here\n", "utf8");
    writeFileSync(join(fixer!.path, "scratch.txt"), "fixer was here\n", "utf8");

    expect(readFileSync(join(hunter!.path, "scratch.txt"), "utf8")).toBe("hunter was here\n");
    expect(readFileSync(join(fixer!.path, "scratch.txt"), "utf8")).toBe("fixer was here\n");

    expect(() => readFileSync(join(targetRepoPath, "scratch.txt"), "utf8")).toThrow();

    const hunterStatus = git(["status", "--porcelain"], hunter!.path);
    const fixerStatus = git(["status", "--porcelain"], fixer!.path);
    expect(hunterStatus).toContain("scratch.txt");
    expect(fixerStatus).toContain("scratch.txt");
    // each worktree's git status is local to it: fixer's untracked scratch.txt does not show hunter's.
    expect(hunterStatus).not.toContain("fixer was here");
  });

  it("allows two detached worktrees at the same commit to coexist, and removes them cleanly", () => {
    const hunterPath = join(options.workRoot, "hunter");
    const fixerPath = join(options.workRoot, "fixer");
    createWorktree(targetRepoPath, hunterPath, options.baseCommit);
    createWorktree(targetRepoPath, fixerPath, options.baseCommit);

    const list = git(["worktree", "list"], targetRepoPath);
    expect(list).toContain(hunterPath);
    expect(list).toContain(fixerPath);

    removeWorktree(targetRepoPath, hunterPath);
    removeWorktree(targetRepoPath, fixerPath);

    const afterRemoval = git(["worktree", "list"], targetRepoPath);
    expect(afterRemoval).not.toContain(hunterPath);
    expect(afterRemoval).not.toContain(fixerPath);
  });

  it("round-trips writeEnvTesting through worktreeEnv for a single role", () => {
    const env = worktreeEnv("hunter", options);
    const dir = join(root, "standalone");
    const path = writeEnvTesting(dir, env);
    expect(readFileSync(path, "utf8")).toContain(`REDIS_DB=${env.redisDb}`);
  });
});
