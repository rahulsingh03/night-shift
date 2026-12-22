import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PestRunner } from "./PestRunner.js";

/**
 * A stand-in for vendor/bin/pest: a tiny executable Node script that reads --log-junit's path from
 * its own argv, writes a junit.xml it is told to write (via NIGHTSHIFT_TEST_JUNIT env var, since the
 * fixture needs to control the *content*, not just the path Pest itself would pick), echoes its argv
 * to stdout so a test can assert which flags PestRunner passed, and exits with a configured code.
 * Behavior is driven entirely by env vars so each test can shape it without touching the file twice.
 */
function writeFakePestBinary(dir: string): string {
  const path = join(dir, "fake-pest.mjs");
  const script = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
console.log("ARGS:" + JSON.stringify(args));
const junitIdx = args.indexOf("--log-junit");
const junitPath = args[junitIdx + 1];
const junitBody = process.env.NIGHTSHIFT_TEST_JUNIT;
if (junitBody !== undefined && junitPath) writeFileSync(junitPath, junitBody, "utf8");
const behavior = process.env.NIGHTSHIFT_TEST_BEHAVIOR ?? "exit0";
if (behavior === "hang") {
  setInterval(() => {}, 1000);
} else if (behavior === "exit1") {
  console.error("a failure happened");
  process.exit(1);
} else {
  process.exit(0);
}
`;
  writeFileSync(path, script, "utf8");
  chmodSync(path, 0o755);
  return path;
}

const PASSING_JUNIT = '<testsuite><testcase name="it works" class="Foo\\BarTest"/></testsuite>';
const FAILING_JUNIT =
  '<testsuite><testcase name="it is flaky" class="Foo\\BarTest"><failure>boom</failure></testcase></testsuite>';

describe("PestRunner", () => {
  let dir: string;
  let binaryPath: string;
  const originalEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-pestrunner-"));
    binaryPath = writeFakePestBinary(dir);
    originalEnv.NIGHTSHIFT_TEST_JUNIT = process.env.NIGHTSHIFT_TEST_JUNIT;
    originalEnv.NIGHTSHIFT_TEST_BEHAVIOR = process.env.NIGHTSHIFT_TEST_BEHAVIOR;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("parses a passing junit.xml into cases, with exitCode 0 and timedOut false", async () => {
    process.env.NIGHTSHIFT_TEST_JUNIT = PASSING_JUNIT;
    process.env.NIGHTSHIFT_TEST_BEHAVIOR = "exit0";
    const runner = new PestRunner({ pestBinary: binaryPath });

    const result = await runner.run({ cwd: dir, timeoutMs: 5_000 });

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.cases).toHaveLength(1);
    expect(result.cases[0]).toMatchObject({ name: "it works", status: "passed" });
  });

  it("parses a failing junit.xml with exitCode 1, and includes the failure message", async () => {
    process.env.NIGHTSHIFT_TEST_JUNIT = FAILING_JUNIT;
    process.env.NIGHTSHIFT_TEST_BEHAVIOR = "exit1";
    const runner = new PestRunner({ pestBinary: binaryPath });

    const result = await runner.run({ cwd: dir, timeoutMs: 5_000 });

    expect(result.exitCode).toBe(1);
    expect(result.cases[0]).toMatchObject({ name: "it is flaky", status: "failed" });
    expect(result.cases[0]?.message).toContain("boom");
    expect(result.output).toContain("a failure happened");
  });

  it("passes --order-by=random and --random-order-seed when a seed is given", async () => {
    process.env.NIGHTSHIFT_TEST_JUNIT = PASSING_JUNIT;
    process.env.NIGHTSHIFT_TEST_BEHAVIOR = "exit0";
    const runner = new PestRunner({ pestBinary: binaryPath });

    const result = await runner.run({ cwd: dir, randomOrderSeed: 42, timeoutMs: 5_000 });

    expect(result.output).toContain("--order-by=random");
    expect(result.output).toContain("--random-order-seed=42");
  });

  it("passes --filter when a single test is targeted, and omits it otherwise", async () => {
    process.env.NIGHTSHIFT_TEST_JUNIT = PASSING_JUNIT;
    process.env.NIGHTSHIFT_TEST_BEHAVIOR = "exit0";
    const runner = new PestRunner({ pestBinary: binaryPath });

    const withFilter = await runner.run({ cwd: dir, filter: "it works", timeoutMs: 5_000 });
    expect(withFilter.output).toContain('"--filter=it works"');

    const withoutFilter = await runner.run({ cwd: dir, timeoutMs: 5_000 });
    expect(withoutFilter.output).not.toContain("--filter");
  });

  it("kills a hanging run at the timeout and reports timedOut: true", async () => {
    process.env.NIGHTSHIFT_TEST_BEHAVIOR = "hang";
    const runner = new PestRunner({ pestBinary: binaryPath });

    const result = await runner.run({ cwd: dir, timeoutMs: 200 });

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.cases).toEqual([]); // the fake binary never got to write junit.xml
  }, 10_000);

  it("returns no cases (not a throw) when the binary does not exist at all", async () => {
    const runner = new PestRunner({ pestBinary: join(dir, "does-not-exist") });

    const result = await runner.run({ cwd: dir, timeoutMs: 2_000 });

    expect(result.exitCode).toBe(-1);
    expect(result.cases).toEqual([]);
    expect(result.output).toContain("[spawn error]");
  });

  it("truncates very long combined output to the last 20 KB", async () => {
    const path = join(dir, "loud-pest.mjs");
    const script = [
      "#!/usr/bin/env node",
      'process.stdout.write("x".repeat(30000));',
      'process.stdout.write("THE-END");',
      "process.exit(0);",
    ].join("\n");
    writeFileSync(path, `${script}\n`, "utf8");
    chmodSync(path, 0o755);
    const runner = new PestRunner({ pestBinary: path });

    const result = await runner.run({ cwd: dir, timeoutMs: 5_000 });

    expect(result.output.length).toBeLessThan(21_000);
    expect(result.output).toContain("THE-END"); // the tail, where the error usually is, survives
    expect(result.output).toContain("truncated");
  });

  it("always passes --configuration=<cwd>/phpunit.nightshift.xml, never the target's own phpunit.xml", async () => {
    process.env.NIGHTSHIFT_TEST_JUNIT = PASSING_JUNIT;
    process.env.NIGHTSHIFT_TEST_BEHAVIOR = "exit0";
    const runner = new PestRunner({ pestBinary: binaryPath });

    const result = await runner.run({ cwd: dir, timeoutMs: 5_000 });

    expect(result.output).toContain(`--configuration=${join(dir, "phpunit.nightshift.xml")}`);
    const template = runner.describeTemplate(dir);
    expect(template).toContain(`${binaryPath} --colors=never --configuration=${join(dir, "phpunit.nightshift.xml")}`);
    expect(template).toContain("--random-order-seed=<seed>");
    expect(template).toContain("--filter=<test>");
  });

  it("spawns with exactly the given child env and redacts DB_PASSWORD from captured output", async () => {
    const fakeCredential = ["not", "a", "real", "value"].join("-");
    const envDump = join(dir, "env-pest.mjs");
    writeFileSync(
      envDump,
      [
        "#!/usr/bin/env node",
        'console.log("DB=" + process.env.DB_DATABASE + " PW=" + process.env.DB_PASSWORD + " STRAY=" + process.env.NIGHTSHIFT_TEST_BEHAVIOR);',
        'console.error("Access denied for password " + process.env.DB_PASSWORD);',
        "process.exit(1);",
        "",
      ].join("\n"),
      "utf8"
    );
    chmodSync(envDump, 0o755);
    process.env.NIGHTSHIFT_TEST_BEHAVIOR = "inherited-only";
    const runner = new PestRunner({ pestBinary: envDump });

    const result = await runner.run({
      cwd: dir,
      timeoutMs: 5_000,
      env: { PATH: process.env.PATH ?? "", DB_DATABASE: "nightshift_test_hunter", DB_PASSWORD: fakeCredential },
    });

    expect(result.output).toContain("DB=nightshift_test_hunter");
    expect(result.output).toContain("STRAY=undefined"); // the child env replaces, not merges with, process.env
    expect(result.output).not.toContain(fakeCredential);
    expect(result.stderr).not.toContain(fakeCredential);
    expect(result.output).toContain("[redacted]");
  });

  it("defaults to <cwd>/vendor/bin/pest when no pestBinary is given", async () => {
    const runner = new PestRunner();
    const result = await runner.run({ cwd: dir, timeoutMs: 2_000 });
    expect(result.exitCode).toBe(-1); // nothing at vendor/bin/pest in this throwaway dir
    expect(result.output).toContain("[spawn error]");
  });
});
