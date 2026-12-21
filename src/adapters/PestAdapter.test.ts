import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PestAdapter, PEST_CHEAT_PATTERNS, detectPest } from "./PestAdapter.js";

describe("detectPest", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-detectpest-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("is true when phpunit.xml is present, even with no composer.json", () => {
    mkdirSync(join(root, "backend"), { recursive: true });
    writeFileSync(join(root, "backend", "phpunit.xml"), "<phpunit></phpunit>\n", "utf8");
    expect(detectPest(root, "backend")).toBe(true);
  });

  it("is true for phpunit.xml.dist or pest.php too", () => {
    mkdirSync(join(root, "a"), { recursive: true });
    writeFileSync(join(root, "a", "phpunit.xml.dist"), "<phpunit></phpunit>\n", "utf8");
    expect(detectPest(root, "a")).toBe(true);

    mkdirSync(join(root, "b"), { recursive: true });
    writeFileSync(join(root, "b", "pest.php"), "<?php\n", "utf8");
    expect(detectPest(root, "b")).toBe(true);
  });

  it("is false when the app subdirectory has none of those files", () => {
    mkdirSync(join(root, "backend"), { recursive: true });
    expect(detectPest(root, "backend")).toBe(false);
  });
});

describe("PestAdapter", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-pestadapter-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("has name \"pest\" and delegates run() to a real PestRunner over the fake pest binary", async () => {
    const pestPath = join(root, "fake-pest.mjs");
    writeFileSync(
      pestPath,
      [
        "#!/usr/bin/env node",
        'import { writeFileSync } from "node:fs";',
        "const args = process.argv.slice(2);",
        'const junitIdx = args.indexOf("--log-junit");',
        'writeFileSync(args[junitIdx + 1], \'<testsuite><testcase name="t" class="FooTest"/></testsuite>\', "utf8");',
        "process.exit(0);",
        "",
      ].join("\n"),
      "utf8"
    );
    chmodSync(pestPath, 0o755);

    const adapter = new PestAdapter({ targetRepoPath: root, appSubdir: "backend", pestBinary: pestPath });
    expect(adapter.name).toBe("pest");

    const result = await adapter.run({ cwd: root, timeoutMs: 5_000 });
    expect(result.exitCode).toBe(0);
    expect(result.cases).toHaveLength(1);
    expect(result.cases[0]).toMatchObject({ name: "t", status: "passed" });
  });

  it("setup() is a no-op: isolation.ts already does the real work unconditionally for Pest", () => {
    const adapter = new PestAdapter({ targetRepoPath: root, appSubdir: "backend" });
    expect(() => adapter.setup(join(root, "backend"))).not.toThrow();
  });

  it("cheatPatterns() returns the module-level PEST_CHEAT_PATTERNS singleton", () => {
    const adapter = new PestAdapter({ targetRepoPath: root, appSubdir: "backend" });
    expect(adapter.cheatPatterns()).toBe(PEST_CHEAT_PATTERNS);
  });

  it("isolationEnv() returns adapter-level metadata without throwing", () => {
    const adapter = new PestAdapter({ targetRepoPath: root, appSubdir: "backend" });
    expect(adapter.isolationEnv("hunter")).toEqual({ CACHE_STORE: "redis" });
    expect(adapter.isolationEnv("fixer")).toEqual({ CACHE_STORE: "redis" });
  });
});

describe("PestAdapter.checkAvailable (startup smoke test)", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-pestadapter-checkavailable-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeVersionAwarePest(dir: string, versionExitCode: number): string {
    const path = join(dir, "version-pest.mjs");
    writeFileSync(
      path,
      [
        "#!/usr/bin/env node",
        "const args = process.argv.slice(2);",
        'if (args.includes("--version")) {',
        '  console.log("Fixture Pest 1.0.0");',
        `  process.exit(${versionExitCode});`,
        "}",
        "process.exit(0);",
        "",
      ].join("\n"),
      "utf8"
    );
    chmodSync(path, 0o755);
    return path;
  }

  it("reports ok:true with the version output when the binary's --version exits 0", async () => {
    const pestPath = writeVersionAwarePest(root, 0);
    const adapter = new PestAdapter({ targetRepoPath: root, appSubdir: "backend", pestBinary: pestPath });

    const check = await adapter.checkAvailable(root);

    expect(check.ok).toBe(true);
    expect(check.detail).toContain("Fixture Pest");
  });

  it("reports ok:false with the command, cwd, and exit code when --version fails", async () => {
    const pestPath = writeVersionAwarePest(root, 1);
    const adapter = new PestAdapter({ targetRepoPath: root, appSubdir: "backend", pestBinary: pestPath });

    const check = await adapter.checkAvailable(root);

    expect(check.ok).toBe(false);
    expect(check.detail).toContain("--version");
    expect(check.detail).toContain(root);
    expect(check.detail).toContain("exited 1");
  });

  it("reports ok:false (a spawn error) when the binary does not exist at all", async () => {
    const adapter = new PestAdapter({ targetRepoPath: root, appSubdir: "backend", pestBinary: join(root, "does-not-exist") });

    const check = await adapter.checkAvailable(root);

    expect(check.ok).toBe(false);
  });
});

describe("PEST_CHEAT_PATTERNS.extractTestBody", () => {
  it("finds a Pest it('name', function () {...}) call by brace-balance", () => {
    const source = "<?php\nit('does a thing', function () {\n    expect(true)->toBeTrue();\n});\n";
    const body = PEST_CHEAT_PATTERNS.extractTestBody(source, "does a thing");
    expect(body).toContain("expect(true)->toBeTrue()");
  });

  it("returns null when the named test is not found", () => {
    const source = "<?php\nit('other test', function () {});\n";
    expect(PEST_CHEAT_PATTERNS.extractTestBody(source, "missing")).toBeNull();
  });
});
