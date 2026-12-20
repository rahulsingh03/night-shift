import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createWorktree,
  linkVendor,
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

  it("setupIsolatedWorkspaces is idempotent: calling it again on an existing worktree reuses it (no git error)", () => {
    const first = setupIsolatedWorkspaces(options);
    const [hunterFirst] = first;
    writeFileSync(join(hunterFirst!.appPath, "left-by-earlier-attempt.txt"), "still here\n", "utf8");

    expect(() => setupIsolatedWorkspaces(options)).not.toThrow();
    const second = setupIsolatedWorkspaces(options);
    const [hunterSecond] = second;
    expect(hunterSecond!.path).toBe(hunterFirst!.path);
    // the worktree was reused, not recreated: an earlier attempt's file survives.
    expect(readFileSync(join(hunterSecond!.appPath, "left-by-earlier-attempt.txt"), "utf8")).toBe("still here\n");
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
