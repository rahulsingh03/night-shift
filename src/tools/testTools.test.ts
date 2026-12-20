import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRunTestsTool } from "./testTools.js";
import { callTool } from "./testHelpers.js";

function writeFakePestBinary(dir: string, junit: string, exitCode: number): string {
  const path = join(dir, "fake-pest.mjs");
  const script = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const junitIdx = args.indexOf("--log-junit");
writeFileSync(args[junitIdx + 1], ${JSON.stringify(junit)}, "utf8");
console.log("saw args: " + JSON.stringify(args));
process.exit(${exitCode});
`;
  writeFileSync(path, script, "utf8");
  chmodSync(path, 0o755);
  return path;
}

const JUNIT_WITH_ONE_FAILURE =
  '<testsuite><testcase name="a" class="C"/>' +
  '<testcase name="b" class="C"><failure>boom</failure></testcase></testsuite>';

describe("createRunTestsTool", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-runtests-tool-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("summarizes a run with no seed/filter given (both optional)", async () => {
    const binary = writeFakePestBinary(dir, JUNIT_WITH_ONE_FAILURE, 1);
    const runTests = createRunTestsTool({ cwd: dir, pestBinary: binary, timeoutMs: 5_000 });

    const result = await callTool(runTests, {});

    expect(result.passed).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.failingTests).toEqual([{ name: "b", message: "boom" }]);
    expect(result.output).not.toContain("--filter"); // not passed
  });

  it("passes seed through as --order-by=random --random-order-seed=N", async () => {
    const binary = writeFakePestBinary(dir, JUNIT_WITH_ONE_FAILURE, 1);
    const runTests = createRunTestsTool({ cwd: dir, pestBinary: binary, timeoutMs: 5_000 });

    const result = await callTool(runTests, { seed: 7 });

    expect(result.output).toContain("--order-by=random");
    expect(result.output).toContain("--random-order-seed=7");
  });

  it("passes a non-empty filter through, and omits an empty one", async () => {
    const binary = writeFakePestBinary(dir, JUNIT_WITH_ONE_FAILURE, 1);
    const runTests = createRunTestsTool({ cwd: dir, pestBinary: binary, timeoutMs: 5_000 });

    const withFilter = await callTool(runTests, { filter: "it works" });
    expect(withFilter.output).toContain("--filter=it works");

    const withEmptyFilter = await callTool(runTests, { filter: "" });
    expect(withEmptyFilter.output).not.toContain("--filter");
  });

  it("caps failingTests at 20 even when more tests fail", async () => {
    const cases = Array.from(
      { length: 25 },
      (_, i) => `<testcase name="t${i}" class="C"><error>boom ${i}</error></testcase>`
    ).join("");
    const binary = writeFakePestBinary(dir, `<testsuite>${cases}</testsuite>`, 1);
    const runTests = createRunTestsTool({ cwd: dir, pestBinary: binary, timeoutMs: 5_000 });

    const result = await callTool(runTests, {});

    expect(result.failed).toBe(25);
    expect(result.failingTests).toHaveLength(20);
    expect(result.failingTests[0]?.message).toBe("boom 0");
  });

  it("converts a missing failure message to null, not undefined, so the result stays JSON-safe", async () => {
    const binary = writeFakePestBinary(dir, '<testsuite><testcase name="x" class="C"><failure/></testcase></testsuite>', 1);
    const runTests = createRunTestsTool({ cwd: dir, pestBinary: binary, timeoutMs: 5_000 });

    const result = await callTool(runTests, {});

    // the junit parser's own fallback (the tag name) still applies; this asserts the tool never
    // passes `undefined` through, which the ?? null guard exists to prevent.
    expect(result.failingTests[0]?.message).not.toBeUndefined();
  });
});
