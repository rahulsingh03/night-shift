import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PestRunner } from "../testrunner/PestRunner.js";
import { Verifier } from "./Verifier.js";

const TEST_ID = "FooTest::it is flaky";
const BEFORE_SOURCE = `<?php\nit('it is flaky', function () {\n    expect(true)->toBeTrue();\n});\n`;

/**
 * A fake vendor/bin/pest that tells isolated runs (has --filter) from full-suite runs (no
 * --filter) apart, keeps its own call counter in a file (each invocation is a fresh process), and
 * fails starting from a configured call number of each kind, so a test can assert exactly how
 * many runs the Verifier made before it gave up.
 */
function writeFakePestBinary(dir: string): string {
  const path = join(dir, "fake-pest.mjs");
  const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
const args = process.argv.slice(2);
const hasFilter = args.some((a) => a.startsWith("--filter="));
const counterFile = process.env.NIGHTSHIFT_COUNTER_FILE;
const kind = hasFilter ? "isolated" : "full";
const counts = existsSync(counterFile) ? JSON.parse(readFileSync(counterFile, "utf8")) : { isolated: 0, full: 0 };
counts[kind] += 1;
writeFileSync(counterFile, JSON.stringify(counts));

const junitIdx = args.indexOf("--log-junit");
const junitPath = args[junitIdx + 1];
const mode = process.env.NIGHTSHIFT_TEST_MODE ?? "all_pass";
const failIsolatedAt = Number(process.env.NIGHTSHIFT_FAIL_ISOLATED_AT ?? "0");
const failFullAt = Number(process.env.NIGHTSHIFT_FAIL_FULL_AT ?? "0");

let fail = false;
if (hasFilter) {
  fail = mode === "not_found" ? false : failIsolatedAt > 0 && counts.isolated >= failIsolatedAt;
}
let exitCode = 0;
if (hasFilter) {
  const notFound = mode === "not_found";
  const caseXml = notFound
    ? "<testcase name=\\"something else\\" class=\\"FooTest\\"/>"
    : fail
      ? "<testcase name=\\"it is flaky\\" class=\\"FooTest\\"><failure>boom</failure></testcase>"
      : "<testcase name=\\"it is flaky\\" class=\\"FooTest\\"/>";
  writeFileSync(junitPath, \`<testsuite>\${caseXml}</testsuite>\`, "utf8");
  exitCode = fail ? 1 : 0;
} else {
  const failFullSuite = failFullAt > 0 && counts.full >= failFullAt;
  writeFileSync(junitPath, "<testsuite><testcase name=\\"it is flaky\\" class=\\"FooTest\\"/><testcase name=\\"x\\" class=\\"C\\"/></testsuite>", "utf8");
  exitCode = failFullSuite ? 1 : 0;
}
process.exit(exitCode);
`;
  writeFileSync(path, script, "utf8");
  chmodSync(path, 0o755);
  return path;
}

describe("Verifier", () => {
  let dir: string;
  let binary: string;
  let counterFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-verifier-"));
    binary = writeFakePestBinary(dir);
    counterFile = join(dir, "counts.json");
    process.env.NIGHTSHIFT_COUNTER_FILE = counterFile;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const key of ["NIGHTSHIFT_COUNTER_FILE", "NIGHTSHIFT_TEST_MODE", "NIGHTSHIFT_FAIL_ISOLATED_AT", "NIGHTSHIFT_FAIL_FULL_AT"]) {
      delete process.env[key];
    }
  });

  function counts(): { isolated: number; full: number } {
    return JSON.parse(readFileSync(counterFile, "utf8"));
  }

  it("passes when every isolated run and every full-suite run is green, and reports the counts", async () => {
    const verifier = new Verifier({
      runner: new PestRunner({ pestBinary: binary }),
      cwd: dir,
      isolatedRuns: 5,
      fullSuiteRuns: 3,
      timeoutMs: 5_000,
    });

    const result = await verifier.verify(TEST_ID, BEFORE_SOURCE, BEFORE_SOURCE);

    expect(result).toMatchObject({ ok: true, isolatedRuns: 5, isolatedPasses: 5, fullSuiteRuns: 3, fullSuitePasses: 3 });
    expect(counts()).toEqual({ isolated: 5, full: 3 });
  });

  it("rejects before running anything when the diff guard itself rejects the fix", async () => {
    const after = "<?php // the test is gone\n";
    const verifier = new Verifier({ runner: new PestRunner({ pestBinary: binary }), cwd: dir, timeoutMs: 5_000 });

    const result = await verifier.verify(TEST_ID, BEFORE_SOURCE, after);

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("test_removed");
    expect(result.isolatedRuns).toBe(0);
    expect(() => counts()).toThrow(); // the fake binary was never even invoked
  });

  it("stops at the first isolated failure and reports exactly how many runs it made", async () => {
    process.env.NIGHTSHIFT_FAIL_ISOLATED_AT = "3";
    const verifier = new Verifier({
      runner: new PestRunner({ pestBinary: binary }),
      cwd: dir,
      isolatedRuns: 50,
      fullSuiteRuns: 10,
      timeoutMs: 5_000,
    });

    const result = await verifier.verify(TEST_ID, BEFORE_SOURCE, BEFORE_SOURCE);

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("isolated_run_failed");
    expect(result.isolatedRuns).toBe(3);
    expect(result.isolatedPasses).toBe(2);
    expect(counts()).toEqual({ isolated: 3, full: 0 }); // never reached the full-suite phase
  });

  it("runs all isolated passes, then stops at the first full-suite failure", async () => {
    process.env.NIGHTSHIFT_FAIL_FULL_AT = "2";
    const verifier = new Verifier({
      runner: new PestRunner({ pestBinary: binary }),
      cwd: dir,
      isolatedRuns: 4,
      fullSuiteRuns: 10,
      timeoutMs: 5_000,
    });

    const result = await verifier.verify(TEST_ID, BEFORE_SOURCE, BEFORE_SOURCE);

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("full_suite_run_failed");
    expect(result.isolatedRuns).toBe(4);
    expect(result.isolatedPasses).toBe(4);
    expect(result.fullSuiteRuns).toBe(2);
    expect(counts()).toEqual({ isolated: 4, full: 2 });
  });

  it("reports test_not_found when the filter never matches the expected case", async () => {
    process.env.NIGHTSHIFT_TEST_MODE = "not_found";
    const verifier = new Verifier({ runner: new PestRunner({ pestBinary: binary }), cwd: dir, isolatedRuns: 2, timeoutMs: 5_000 });

    const result = await verifier.verify(TEST_ID, BEFORE_SOURCE, BEFORE_SOURCE);

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("test_not_found");
  });

  it("defaults to 50 isolated and 10 full-suite runs when not overridden", async () => {
    const verifier = new Verifier({ runner: new PestRunner({ pestBinary: binary }), cwd: dir, timeoutMs: 15_000 });

    const result = await verifier.verify(TEST_ID, BEFORE_SOURCE, BEFORE_SOURCE);

    expect(result).toMatchObject({ ok: true, isolatedRuns: 50, fullSuiteRuns: 10 });
  }, 20_000);
});
