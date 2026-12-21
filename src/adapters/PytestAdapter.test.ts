import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PYTEST_CHEAT_PATTERNS, PytestAdapter, detectPytest } from "./PytestAdapter.js";

describe("detectPytest", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-detectpytest-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("is true for pytest.ini", () => {
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "app", "pytest.ini"), "[pytest]\n", "utf8");
    expect(detectPytest(root, "app")).toBe(true);
  });

  it("is true for conftest.py", () => {
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "app", "conftest.py"), "", "utf8");
    expect(detectPytest(root, "app")).toBe(true);
  });

  it("is true for pyproject.toml with a [tool.pytest...] section", () => {
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "app", "pyproject.toml"), "[tool.pytest.ini_options]\naddopts = \"-ra\"\n", "utf8");
    expect(detectPytest(root, "app")).toBe(true);
  });

  it("is false for a pyproject.toml with no pytest section", () => {
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "app", "pyproject.toml"), "[tool.black]\n", "utf8");
    expect(detectPytest(root, "app")).toBe(false);
  });

  it("is true for setup.cfg with a [tool:pytest] section", () => {
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "app", "setup.cfg"), "[tool:pytest]\n", "utf8");
    expect(detectPytest(root, "app")).toBe(true);
  });

  it("is false when none of the signals are present", () => {
    mkdirSync(join(root, "app"), { recursive: true });
    expect(detectPytest(root, "app")).toBe(false);
  });
});

describe("PytestAdapter", () => {
  it('has name "pytest" and setup()/isolationEnv() are no-ops/empty by design', () => {
    const adapter = new PytestAdapter();
    const dir = mkdtempSync(join(tmpdir(), "nightshift-pytestadapter-setup-"));
    try {
      expect(adapter.name).toBe("pytest");
      expect(() => adapter.setup(dir)).not.toThrow();
      expect(adapter.isolationEnv("fixer")).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns no cases (not a throw) when the configured binary does not exist", async () => {
    const adapter = new PytestAdapter({ pytestBinary: "/does/not/exist/pytest" });
    const dir = mkdtempSync(join(tmpdir(), "nightshift-pytestadapter-"));
    try {
      const result = await adapter.run({ cwd: dir, timeoutMs: 2_000 });
      expect(result.exitCode).toBe(-1);
      expect(result.cases).toEqual([]);
      expect(result.output).toContain("[spawn error]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cheatPatterns() returns the module-level PYTEST_CHEAT_PATTERNS singleton", () => {
    const adapter = new PytestAdapter();
    expect(adapter.cheatPatterns()).toBe(PYTEST_CHEAT_PATTERNS);
  });
});

describe("PytestAdapter.checkAvailable (startup smoke test)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-pytest-smoke-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function create_version_pytest_binary(root: string, exit_code: number): string {
    const path = join(root, "version-pytest.mjs");
    writeFileSync(
      path,
      [
        "#!/usr/bin/env node",
        "const args = process.argv.slice(2);",
        "if (args.includes('--version')) {",
        "  process.stdout.write('pytest 7.0.0 fixture');",
        `  process.exit(${exit_code});`,
        "} else {",
        "  process.exit(0);",
        "}",
        "",
      ].join("\n"),
      "utf8"
    );
    chmodSync(path, 0o755);
    return path;
  }

  it("reports ok:true with the version output when the binary's --version exits 0", async () => {
    const pytestPath = create_version_pytest_binary(dir, 0);
    const adapter = new PytestAdapter({ pytestBinary: pytestPath });

    const check = await adapter.checkAvailable(dir);

    expect(check.ok).toBe(true);
    expect(check.detail).toContain("pytest");
  });

  it("reports ok:false with the command, cwd and exit code when --version fails", async () => {
    const pytestPath = create_version_pytest_binary(dir, 1);
    const adapter = new PytestAdapter({ pytestBinary: pytestPath });

    const check = await adapter.checkAvailable(dir);

    expect(check.ok).toBe(false);
    expect(check.detail).toContain("--version");
    expect(check.detail).toContain(dir);
    expect(check.detail).toContain("exited 1");
  });

  it("reports ok:false (a spawn error) when the configured binary does not exist", async () => {
    const adapter = new PytestAdapter({ pytestBinary: "/does/not/exist/pytest" });

    const check = await adapter.checkAvailable(dir);

    expect(check.ok).toBe(false);
  });
});

describe("PYTEST_CHEAT_PATTERNS.extractTestBody", () => {
  it("finds a def test_name(...): function body by indentation, not braces", () => {
    const source = ["def test_adds_up():", "    a = 1", "    b = 2", "    assert a + b == 3", "", "def test_other():", "    pass"].join(
      "\n"
    );
    const body = PYTEST_CHEAT_PATTERNS.extractTestBody(source, "test_adds_up");
    expect(body).toContain("assert a + b == 3");
    expect(body).not.toContain("def test_other");
  });

  it("returns null when the named test is not found", () => {
    const source = "def test_other():\n    pass\n";
    expect(PYTEST_CHEAT_PATTERNS.extractTestBody(source, "test_missing")).toBeNull();
  });
});
