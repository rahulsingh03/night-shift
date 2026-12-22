import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findProtectedRoot, loadConfig, NightShiftConfigError, redactedConfigSummary } from "./env.js";

describe("PROTECTED_REPO_PATHS", () => {
  let root: string;
  let protectedRepo: string;
  let otherRepo: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "nightshift-protected-")));
    protectedRepo = join(root, "protected-repo");
    otherRepo = join(root, "other-repo");
    mkdirSync(join(protectedRepo, "backend"), { recursive: true });
    mkdirSync(otherRepo, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const env = (target: string, protectedPaths: string): NodeJS.ProcessEnv => ({
    TARGET_REPO_PATH: target,
    NIGHTSHIFT_FAKE_MODEL: "1",
    PROTECTED_REPO_PATHS: protectedPaths,
  });

  it("parses a comma-separated list into absolute paths on the config", () => {
    const config = loadConfig(env(otherRepo, ` ${protectedRepo} , ${join(root, "x")} `), root);
    expect(config.protectedRepoPaths).toEqual([protectedRepo, join(root, "x")]);
  });

  it("rejects a relative entry", () => {
    expect(() => loadConfig(env(otherRepo, "relative/repo"), root)).toThrow(/must be absolute/);
  });

  it("refuses to start when TARGET_REPO_PATH is a protected path", () => {
    expect(() => loadConfig(env(protectedRepo, protectedRepo), root)).toThrow(NightShiftConfigError);
    expect(() => loadConfig(env(protectedRepo, protectedRepo), root)).toThrow(/refusing to start/);
  });

  it("refuses to start when TARGET_REPO_PATH is inside a protected path", () => {
    expect(() => loadConfig(env(join(protectedRepo, "backend"), protectedRepo), root)).toThrow(/protected repo/);
  });

  it("refuses a target that reaches a protected path through a symlink (compared by realpath)", () => {
    const link = join(root, "sneaky-link");
    symlinkSync(protectedRepo, link, "dir");
    expect(() => loadConfig(env(link, protectedRepo), root)).toThrow(/protected repo/);
  });

  it("allows a sibling whose name merely starts with the protected path", () => {
    const sibling = `${protectedRepo}-copy`;
    mkdirSync(sibling);
    expect(findProtectedRoot(sibling, [protectedRepo])).toBeNull();
    expect(() => loadConfig(env(sibling, protectedRepo), root)).not.toThrow();
  });

  it("parses TARGET_CLONE_PATHS as normalized relative paths and rejects ones leaving the repo", () => {
    const config = loadConfig({ ...env(otherRepo, protectedRepo), TARGET_CLONE_PATHS: " backend/public/build/ , ./a//b " }, root);
    expect(config.targetClonePaths).toEqual(["backend/public/build", "a/b"]);
    expect(Object.isFrozen(config.targetClonePaths)).toBe(true);
    for (const bad of ["../x", "/abs/path", "."]) {
      expect(() => loadConfig({ ...env(otherRepo, protectedRepo), TARGET_CLONE_PATHS: bad }, root)).toThrow(/TARGET_CLONE_PATHS/);
    }
  });

  it("returns a frozen config", () => {
    const config = loadConfig(env(otherRepo, protectedRepo), root);
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.protectedRepoPaths)).toBe(true);
  });

  it("redactedConfigSummary never contains the DB password", () => {
    const secret = ["not", "a", "real", "value"].join("-");
    const config = loadConfig({ ...env(otherRepo, protectedRepo), NIGHTSHIFT_DB_USERNAME: "nightshift", NIGHTSHIFT_DB_PASSWORD: secret }, root);
    const summary = redactedConfigSummary(config);
    expect(summary).not.toContain(secret);
    expect(summary).toMatch(/dbPassword=\[redacted\]/);
    expect(summary).toContain("dbUsername=nightshift");
  });
});
