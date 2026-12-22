import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NightShiftConfig } from "../config/env.js";
import { FakeFixerAgent } from "../fixer/FixerAgent.js";
import { FakeHunterAgent } from "../hunter/HunterAgent.js";
import { setupIsolatedWorkspaces } from "../workspace/isolation.js";
import { buildFixerResources, buildHunterResources } from "./buildContexts.js";

// Test-only helper for a fixture repo; same PATH-by-design reasoning as other gitOps-adjacent tests.
function git(args: readonly string[], cwd: string): string {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createFixtureTargetRepo(root: string): string {
  const repoPath = join(root, "fixture-drop");
  git(["init", "-q", repoPath], root);
  mkdirSync(join(repoPath, "backend"), { recursive: true });
  writeFileSync(join(repoPath, "backend", ".env"), "APP_KEY=base64:fixture\n", "utf8");
  writeFileSync(join(repoPath, "backend", "phpunit.xml"), "<phpunit><php></php></phpunit>\n", "utf8");
  git(["add", "."], repoPath);
  git(["-c", "user.email=t@t.local", "-c", "user.name=T", "commit", "-q", "-m", "initial"], repoPath);
  return repoPath;
}

describe("buildHunterResources / buildFixerResources", () => {
  let root: string;
  let config: NightShiftConfig;
  let targetRepoPath: string;
  let baseCommit: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-buildcontexts-"));
    targetRepoPath = createFixtureTargetRepo(root);
    baseCommit = git(["rev-parse", "HEAD"], targetRepoPath);
    config = {
      omegaModel: undefined,
      targetRepoPath,
      appSubdir: "backend",
      targetAdapter: "auto",
      targetTestCommand: undefined,
      targetJunitPath: undefined,
      runHours: 6,
      maxUsd: 5,
      maxOutputTokens: 16_384,
      reasoningEffort: undefined,
      maxTurns: 20,
      dbPrefix: "nightshift_test_",
      cachePrefix: "nightshift_cache_",
      redisPrefix: "nightshift:",
      queuePrefix: "nightshift_queue_",
      dbHost: "127.0.0.1",
      dbPort: 3306,
      redisHost: "127.0.0.1",
      redisPort: 6379,
      queueDbPath: ".omega-state/nightshift.sqlite",
      runsRoot: join(root, "runs"),
      workRoot: join(root, ".work"),
      nightShiftRoot: root,
      dbUsername: undefined,
      dbPassword: undefined,
      protectedRepoPaths: [],
      targetClonePaths: [],
      fakeModel: true,
      maxTokensPerTask: 200_000,
    };
    setupIsolatedWorkspaces({
      targetRepoPath,
      workRoot: config.workRoot,
      baseCommit,
      dbPrefix: config.dbPrefix,
      cachePrefix: config.cachePrefix,
      redisPrefix: config.redisPrefix,
      queuePrefix: config.queuePrefix,
      appSubdir: config.appSubdir,
      dbHost: config.dbHost,
      dbPort: config.dbPort,
      redisHost: config.redisHost,
      redisPort: config.redisPort,
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("builds a FakeHunterAgent context when fakeModel is set, with every resource opened", () => {
    const resources = buildHunterResources(config, "run-1");
    try {
      expect(resources.context.agent).toBeInstanceOf(FakeHunterAgent);
      expect(resources.context.cwd).toBe(join(config.workRoot, "hunter", "backend"));
      // the queue db is runId-scoped, shared across both roles of the same run
      expect(resources.paths.queueDbPath).toContain("run-1");
      expect(resources.queue.listAll()).toEqual([]); // opens cleanly, starts empty
    } finally {
      resources.close();
    }
  });

  it("builds a FakeFixerAgent context when fakeModel is set, pinned to the same base commit", () => {
    const resources = buildFixerResources(config, "run-1", baseCommit);
    try {
      expect(resources.context.agent).toBeInstanceOf(FakeFixerAgent);
      expect(resources.context.baseCommit).toBe(baseCommit);
      expect(resources.context.appPath).toBe(join(config.workRoot, "fixer", "backend"));
    } finally {
      resources.close();
    }
  });

  it("hunter and fixer resources for the same run share one queue database", () => {
    const hunter = buildHunterResources(config, "run-1");
    const fixer = buildFixerResources(config, "run-1", baseCommit);
    try {
      hunter.context.queue.registerCandidate("FooTest::t");
      expect(fixer.context.queue.getByTestId("FooTest::t")).not.toBeNull();
    } finally {
      hunter.close();
      fixer.close();
    }
  });
});
