import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createWorktree,
  linkVendor,
  listWorktrees,
  parseWorktreeListPorcelain,
  removeWorktree,
  resolvePinnedCommit,
  setupIsolatedWorkspaces,
  worktreeEnv,
  writeEnvTesting,
  type IsolationOptions,
} from "./isolation.js";
import { EventLog } from "../events/EventLog.js";

// Test-only helper for a fixture repo; same PATH-by-design reasoning as isolation.ts's runGit.
function git(args: readonly string[], cwd: string): string {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const APP_SUBDIR = "app";

/**
 * A throwaway repo standing in for Drop, with an app/ subdirectory holding a .env (APP_KEY plus a
 * few other real-looking keys) and a vendor/ directory, so tests never touch a real checkout.
 */
function createFixtureRepo(root: string): string {
  const repoPath = join(root, "fixture-drop");
  git(["init", "-q", repoPath], root);
  mkdirSync(join(repoPath, APP_SUBDIR), { recursive: true });
  writeFileSync(join(repoPath, "README.md"), "fixture drop repo\n", "utf8");
  writeFileSync(
    join(repoPath, APP_SUBDIR, ".env"),
    ["APP_KEY=base64:fixture-key-not-real", "APP_NAME=FixtureDrop", "DB_CONNECTION=mysql", "REDIS_CLIENT=phpredis"].join("\n") + "\n",
    "utf8"
  );
  writeFileSync(
    join(repoPath, APP_SUBDIR, "phpunit.xml"),
    [
      "<?xml version=\"1.0\"?>",
      "<phpunit><php>",
      '<server name="APP_ENV" value="testing"/>',
      '<server name="DB_DATABASE" value="drop_testing"/>',
      '<server name="REDIS_DB" value="11" />',
      "</php></phpunit>",
      "",
    ].join("\n"),
    "utf8"
  );
  git(["add", "."], repoPath);
  git(["-c", "user.email=test@nightshift.local", "-c", "user.name=Night Shift Test", "commit", "-q", "-m", "initial"], repoPath);
  // vendor/ is created after the commit, like a real composer install, and must stay untracked.
  mkdirSync(join(repoPath, APP_SUBDIR, "vendor"), { recursive: true });
  writeFileSync(join(repoPath, APP_SUBDIR, "vendor", "autoload.php"), "<?php // fixture\n", "utf8");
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
      appSubdir: APP_SUBDIR,
      dbHost: "127.0.0.1",
      dbPort: 3306,
      redisHost: "127.0.0.1",
      redisPort: 6379,
    };
  });

  afterEach(() => {
    // maxRetries/retryDelay: a git worktree directory can briefly hold a lock file under heavy
    // parallel test load; a bare force:true can race it as ENOTEMPTY, so retry a few times.
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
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

  it("creates each role's worktree checked out at the pinned base commit, under appSubdir", () => {
    const handles = setupIsolatedWorkspaces(options);
    expect(handles).toHaveLength(2);

    for (const handle of handles) {
      const head = git(["rev-parse", "HEAD"], handle.path);
      expect(head).toBe(options.baseCommit);
      expect(handle.appPath).toBe(join(handle.path, APP_SUBDIR));
      expect(existsSync(join(handle.appPath, ".env"))).toBe(true); // the fixture's committed file is present
    }
  });

  it("generates a phpunit.nightshift.xml with DB_DATABASE/REDIS_DB stripped, so .env.testing's values win", () => {
    const handles = setupIsolatedWorkspaces(options);
    for (const handle of handles) {
      expect(handle.phpunitConfigPath).toBe(join(handle.appPath, "phpunit.nightshift.xml"));
      const generated = readFileSync(handle.phpunitConfigPath!, "utf8");
      expect(generated).not.toContain("DB_DATABASE");
      expect(generated).not.toContain("REDIS_DB");
      expect(generated).toContain('name="APP_ENV"');
      // the original, tracked phpunit.xml in the worktree is untouched
      expect(readFileSync(join(handle.appPath, "phpunit.xml"), "utf8")).toContain("DB_DATABASE");
    }
  });

  it("writes a role-specific .env.testing inside each worktree's appSubdir, carrying APP_KEY forward", () => {
    const handles = setupIsolatedWorkspaces(options);
    for (const handle of handles) {
      const contents = readFileSync(join(handle.appPath, ".env.testing"), "utf8");
      expect(contents).toContain("APP_ENV=testing");
      expect(contents).toContain("APP_KEY=base64:fixture-key-not-real"); // copied from the target's real .env
      expect(contents).toContain(`DB_DATABASE=${handle.env.dbDatabase}`);
      expect(contents).toContain("DB_HOST=127.0.0.1");
      expect(contents).toContain(`REDIS_DB=${handle.env.redisDb}`);
      expect(contents).toContain(`CACHE_PREFIX=${handle.env.cachePrefix}`);
      expect(contents).toContain(`QUEUE_CONNECTION=${handle.env.queueName}`);
    }

    const [hunter, fixer] = handles;
    const hunterEnvFile = readFileSync(join(hunter!.appPath, ".env.testing"), "utf8");
    const fixerEnvFile = readFileSync(join(fixer!.appPath, ".env.testing"), "utf8");
    expect(hunterEnvFile).not.toBe(fixerEnvFile);
  });

  it("symlinks vendor/ from the target's checkout into each worktree, instead of a slow composer install", () => {
    const handles = setupIsolatedWorkspaces(options);
    for (const handle of handles) {
      const vendorPath = join(handle.appPath, "vendor");
      expect(lstatSync(vendorPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(vendorPath)).toBe(join(targetRepoPath, APP_SUBDIR, "vendor"));
      expect(readFileSync(join(vendorPath, "autoload.php"), "utf8")).toContain("fixture");
    }
  });

  it("linkVendor is a no-op when the link already exists or the source has no vendor yet", () => {
    const appPath = join(root, "standalone-app");
    mkdirSync(appPath, { recursive: true });
    expect(() => linkVendor(targetRepoPath, appPath, APP_SUBDIR)).not.toThrow();
    expect(existsSync(join(appPath, "vendor"))).toBe(true);
    expect(() => linkVendor(targetRepoPath, appPath, APP_SUBDIR)).not.toThrow(); // second call: already linked

    const noVendorYet = join(root, "no-vendor-app");
    mkdirSync(noVendorYet, { recursive: true });
    expect(() => linkVendor(join(root, "nowhere"), noVendorYet, APP_SUBDIR)).not.toThrow();
    expect(existsSync(join(noVendorYet, "vendor"))).toBe(false);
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

  it("setupIsolatedWorkspaces is idempotent: a second call on existing worktrees reuses them (no git error)", () => {
    const first = setupIsolatedWorkspaces(options);
    const [hunterFirst, fixerFirst] = first;

    const second = setupIsolatedWorkspaces(options);
    const [hunterSecond, fixerSecond] = second;

    expect(hunterSecond!.path).toBe(hunterFirst!.path);
    expect(fixerSecond!.path).toBe(fixerFirst!.path);
    expect(hunterSecond!.workspaceOutcome).toBe("workspace_reused");
    expect(fixerSecond!.workspaceOutcome).toBe("workspace_reused");
  });

  it("case: registered and healthy -- reuses the worktree without calling `git worktree add` again", () => {
    const first = setupIsolatedWorkspaces(options);
    const [hunterFirst] = first;
    const headBefore = git(["rev-parse", "HEAD"], hunterFirst!.path);

    const registeredBefore = listWorktrees(targetRepoPath).map((w) => w.path);
    expect(registeredBefore.some((p) => p.endsWith("/hunter"))).toBe(true);

    const second = setupIsolatedWorkspaces(options);
    const [hunterSecond] = second;

    expect(hunterSecond!.workspaceOutcome).toBe("workspace_reused");
    expect(git(["rev-parse", "HEAD"], hunterSecond!.path)).toBe(headBefore);
  });

  it("case: Hunter is reused with a clean checkout, discarding leftover scratch state", () => {
    const first = setupIsolatedWorkspaces(options);
    const [hunterFirst] = first;
    writeFileSync(join(hunterFirst!.path, "scratch-from-earlier-attempt.txt"), "leftover\n", "utf8");
    expect(existsSync(join(hunterFirst!.path, "scratch-from-earlier-attempt.txt"))).toBe(true);

    const second = setupIsolatedWorkspaces(options);
    const [hunterSecond] = second;

    expect(hunterSecond!.workspaceOutcome).toBe("workspace_reused");
    // the clean checkout removed the untracked leftover file
    expect(existsSync(join(hunterSecond!.path, "scratch-from-earlier-attempt.txt"))).toBe(false);
  });

  it("case: Fixer is reused as is, keeping its in-progress nightshift/fix-* branch and edits", () => {
    const first = setupIsolatedWorkspaces(options);
    const [, fixerFirst] = first;
    git(["checkout", "-b", "nightshift/fix-some-test"], fixerFirst!.path);
    writeFileSync(join(fixerFirst!.path, "in-progress-fix.txt"), "mid-fix edit\n", "utf8");

    const second = setupIsolatedWorkspaces(options);
    const [, fixerSecond] = second;

    expect(fixerSecond!.workspaceOutcome).toBe("workspace_reused");
    expect(git(["branch", "--show-current"], fixerSecond!.path)).toBe("nightshift/fix-some-test");
    expect(readFileSync(join(fixerSecond!.path, "in-progress-fix.txt"), "utf8")).toBe("mid-fix edit\n");
  });

  it("case: missing -- creates a fresh worktree when nothing exists at the path yet", () => {
    const handles = setupIsolatedWorkspaces(options);
    for (const handle of handles) {
      expect(handle.workspaceOutcome).toBe("workspace_created");
    }
  });

  it("case: directory exists but isn't registered -- prunes, recreates inside workRoot, and never recreates outside it", () => {
    const hunterPath = join(options.workRoot, "hunter");
    mkdirSync(hunterPath, { recursive: true });
    writeFileSync(join(hunterPath, "not-a-worktree.txt"), "plain directory, never registered\n", "utf8");

    const handles = setupIsolatedWorkspaces(options);
    const hunter = handles.find((h) => h.role === "hunter")!;

    expect(hunter.workspaceOutcome).toBe("workspace_recreated");
    expect(existsSync(join(hunter.path, "not-a-worktree.txt"))).toBe(false);
    expect(git(["rev-parse", "HEAD"], hunter.path)).toBe(options.baseCommit);
  });

  it("case: registration is stale (worktree created then its directory deleted outside git) -- prunes and recreates", () => {
    const first = setupIsolatedWorkspaces(options);
    const [hunterFirst] = first;
    // Simulate the directory vanishing without `git worktree remove` ever running (e.g. a crash
    // mid-cleanup), leaving git's own registration stale.
    rmSync(hunterFirst!.path, { recursive: true, force: true });

    const handles = setupIsolatedWorkspaces(options);
    const hunter = handles.find((h) => h.role === "hunter")!;

    expect(hunter.workspaceOutcome).toBe("workspace_recreated");
    expect(existsSync(join(hunter.path, ".git"))).toBe(true);
    expect(git(["rev-parse", "HEAD"], hunter.path)).toBe(options.baseCommit);
  });

  it("logs one event per role via options.events: workspace_created on first setup, workspace_reused on the second", () => {
    const eventsPath = join(root, "events.jsonl");
    const events = new EventLog(eventsPath, "supervisor");

    setupIsolatedWorkspaces({ ...options, events });
    setupIsolatedWorkspaces({ ...options, events });

    const lines = readFileSync(eventsPath, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { type: string; detail: string });

    const created = lines.filter((e) => e.type === "workspace_created");
    const reused = lines.filter((e) => e.type === "workspace_reused");
    expect(created).toHaveLength(2); // hunter + fixer, first call
    expect(reused).toHaveLength(2); // hunter + fixer, second call
    expect(created.some((e) => e.detail.includes("role=hunter"))).toBe(true);
    expect(created.some((e) => e.detail.includes("role=fixer"))).toBe(true);
  });

  it("writeEnvTesting only rewrites .env.testing when its computed contents actually differ", () => {
    const handles = setupIsolatedWorkspaces(options);
    const [hunter] = handles;
    const envTestingPath = join(hunter!.appPath, ".env.testing");
    const beforeMtime = statSync(envTestingPath).mtimeMs;

    // Unchanged config: the second call must not touch the file at all.
    writeEnvTesting(hunter!.appPath, hunter!.env, options);
    expect(statSync(envTestingPath).mtimeMs).toBe(beforeMtime);

    // Changed config (a different DB port): the file must be rewritten with the new value.
    writeEnvTesting(hunter!.appPath, hunter!.env, { ...options, dbPort: 3307 });
    expect(readFileSync(envTestingPath, "utf8")).toContain("DB_PORT=3307");
  });

  it("parseWorktreeListPorcelain reads path/branch/detached/prunable from real git output", () => {
    const handles = setupIsolatedWorkspaces(options);
    const [hunter] = handles;
    const output = git(["worktree", "list", "--porcelain"], targetRepoPath);
    const parsed = parseWorktreeListPorcelain(output);

    expect(parsed.length).toBeGreaterThanOrEqual(3); // main checkout + hunter + fixer
    const hunterEntry = parsed.find((entry) => entry.path === hunter!.path || entry.path.endsWith("/hunter"));
    expect(hunterEntry).toBeDefined();
    expect(hunterEntry!.detached).toBe(true);
    expect(hunterEntry!.prunable).toBe(false);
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

  it("round-trips writeEnvTesting through worktreeEnv for a single role, with no source .env present", () => {
    const env = worktreeEnv("hunter", options);
    const appPath = join(root, "standalone", APP_SUBDIR);
    const path = writeEnvTesting(appPath, env, { ...options, targetRepoPath: join(root, "nowhere") });
    const contents = readFileSync(path, "utf8");
    expect(contents).toContain(`REDIS_DB=${env.redisDb}`);
    expect(contents).not.toContain("APP_KEY="); // nothing to copy forward; absence, not a blank line
  });
});
