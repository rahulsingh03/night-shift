import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GENERIC_CHEAT_PATTERNS, GenericCommandAdapter } from "./GenericCommandAdapter.js";

/**
 * A tiny Node "test command" standing in for any language's real one: writes JUnit XML naming one
 * case after its own first positional arg (the JUnit path) and, if given, its second (a filter
 * value) — exercising exactly what a real user's own command template is responsible for quoting.
 */
function writeFakeCommand(dir: string): string {
  const path = join(dir, "fake-test-command.mjs");
  const script = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const junitPath = args[0];
const caseName = args[1] || "default case";
writeFileSync(junitPath, \`<testsuite><testcase name="\${caseName}" class="GenericTest"/></testsuite>\`, "utf8");
console.log("ARGS:" + JSON.stringify(args));
process.exit(Number(process.env.NIGHTSHIFT_TEST_EXIT ?? "0"));
`;
  writeFileSync(path, script, "utf8");
  chmodSync(path, 0o755);
  return path;
}

describe("GenericCommandAdapter", () => {
  let dir: string;
  let commandPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-genericadapter-"));
    commandPath = writeFakeCommand(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.NIGHTSHIFT_TEST_EXIT;
  });

  it('has name "generic" and substitutes {junitPath} into both the command and the default junit path template', async () => {
    const adapter = new GenericCommandAdapter({ testCommandTemplate: `node "${commandPath}" {junitPath}` });
    expect(adapter.name).toBe("generic");

    const result = await adapter.run({ cwd: dir, timeoutMs: 5_000 });
    expect(result.exitCode).toBe(0);
    expect(result.cases).toHaveLength(1);
    expect(result.cases[0]).toMatchObject({ name: "default case", status: "passed" });
  });

  it("substitutes {filter} into the command template, quoted by the template itself", async () => {
    const adapter = new GenericCommandAdapter({
      testCommandTemplate: `node "${commandPath}" {junitPath} "{filter}"`,
    });

    const result = await adapter.run({ cwd: dir, filter: "it works", timeoutMs: 5_000 });
    expect(result.cases[0]?.name).toBe("it works");
  });

  it("honors an explicit junitPathTemplate instead of the default {junitPath}", async () => {
    const fixedJunitPath = join(dir, "fixed-junit.xml");
    const adapter = new GenericCommandAdapter({
      testCommandTemplate: `node "${commandPath}" "${fixedJunitPath}"`,
      junitPathTemplate: fixedJunitPath,
    });

    const result = await adapter.run({ cwd: dir, timeoutMs: 5_000 });
    expect(result.cases).toHaveLength(1);
  });

  it("returns no cases (not a throw) when the command never writes JUnit XML", async () => {
    const adapter = new GenericCommandAdapter({ testCommandTemplate: "true" });
    const result = await adapter.run({ cwd: dir, timeoutMs: 5_000 });
    expect(result.exitCode).toBe(0);
    expect(result.cases).toEqual([]);
  });

  it("kills a hanging command at the timeout and reports timedOut: true", async () => {
    const adapter = new GenericCommandAdapter({ testCommandTemplate: "sleep 30" });
    const result = await adapter.run({ cwd: dir, timeoutMs: 200 });
    expect(result.timedOut).toBe(true);
  }, 10_000);

  it("setup() and isolationEnv() are no-ops: the user's own command owns its project", () => {
    const adapter = new GenericCommandAdapter({ testCommandTemplate: "true" });
    expect(() => adapter.setup(dir)).not.toThrow();
    expect(adapter.isolationEnv("hunter")).toEqual({});
  });

  it("cheatPatterns() treats the whole file as the test body (no universal test-body syntax)", () => {
    const adapter = new GenericCommandAdapter({ testCommandTemplate: "true" });
    expect(adapter.cheatPatterns()).toBe(GENERIC_CHEAT_PATTERNS);
    expect(GENERIC_CHEAT_PATTERNS.extractTestBody("whole file content", "anything")).toBe("whole file content");
  });

  it("checkAvailable() is always ok: no universal --version concept for an arbitrary command", async () => {
    const adapter = new GenericCommandAdapter({ testCommandTemplate: "false" }); // would fail if actually run
    const check = await adapter.checkAvailable(dir);
    expect(check.ok).toBe(true);
  });
});
