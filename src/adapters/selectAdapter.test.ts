import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GenericCommandAdapter } from "./GenericCommandAdapter.js";
import { PestAdapter } from "./PestAdapter.js";
import { PytestAdapter } from "./PytestAdapter.js";
import { AdapterSelectionError, selectAdapter } from "./selectAdapter.js";

describe("selectAdapter", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-selectadapter-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('forces PestAdapter when targetAdapter is "pest", regardless of what is on disk', () => {
    mkdirSync(join(root, "app"), { recursive: true });
    const adapter = selectAdapter({ targetAdapter: "pest", targetRepoPath: root, appSubdir: "app" });
    expect(adapter).toBeInstanceOf(PestAdapter);
  });

  it('forces PytestAdapter when targetAdapter is "pytest"', () => {
    const adapter = selectAdapter({ targetAdapter: "pytest", targetRepoPath: root, appSubdir: "app" });
    expect(adapter).toBeInstanceOf(PytestAdapter);
  });

  it('forces GenericCommandAdapter when targetAdapter is "generic" and a command is configured', () => {
    const adapter = selectAdapter({
      targetAdapter: "generic",
      targetRepoPath: root,
      appSubdir: "app",
      targetTestCommand: "echo hi",
    });
    expect(adapter).toBeInstanceOf(GenericCommandAdapter);
  });

  it('"generic" without TARGET_TEST_COMMAND is a named config error, not a silent fallback', () => {
    expect(() => selectAdapter({ targetAdapter: "generic", targetRepoPath: root, appSubdir: "app" })).toThrow(
      AdapterSelectionError
    );
    expect(() => selectAdapter({ targetAdapter: "generic", targetRepoPath: root, appSubdir: "app" })).toThrow(
      /TARGET_TEST_COMMAND/
    );
  });

  it('"auto" picks Pest when phpunit.xml is present (Drop\'s own shape)', () => {
    mkdirSync(join(root, "backend"), { recursive: true });
    writeFileSync(join(root, "backend", "phpunit.xml"), "<phpunit></phpunit>\n", "utf8");
    const adapter = selectAdapter({ targetAdapter: "auto", targetRepoPath: root, appSubdir: "backend" });
    expect(adapter).toBeInstanceOf(PestAdapter);
  });

  it('"auto" picks pytest when no Pest signal is present but a pytest one is', () => {
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "app", "pytest.ini"), "[pytest]\n", "utf8");
    const adapter = selectAdapter({ targetAdapter: "auto", targetRepoPath: root, appSubdir: "app" });
    expect(adapter).toBeInstanceOf(PytestAdapter);
  });

  it('"auto" falls back to the generic adapter when TARGET_TEST_COMMAND is set and neither stack is detected', () => {
    mkdirSync(join(root, "app"), { recursive: true });
    const adapter = selectAdapter({
      targetAdapter: "auto",
      targetRepoPath: root,
      appSubdir: "app",
      targetTestCommand: "echo hi",
    });
    expect(adapter).toBeInstanceOf(GenericCommandAdapter);
  });

  it('"auto" with no detectable stack and no configured command is a clear error, never a silent guess', () => {
    mkdirSync(join(root, "app"), { recursive: true });
    expect(() => selectAdapter({ targetAdapter: "auto", targetRepoPath: root, appSubdir: "app" })).toThrow(
      AdapterSelectionError
    );
  });
});
