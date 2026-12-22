import { tool } from "@future-agi/omega-core";
import { PestRunner } from "../testrunner/PestRunner.js";

/** Per the brief's rule: truncate tool output to the last 200 lines or 20 KB, whichever is tighter. */
const MAX_OUTPUT_LINES = 200;
const MAX_OUTPUT_CHARS = 20_000;

function boundOutput(text: string): string {
  const lines = text.split("\n");
  const byLines = lines.length > MAX_OUTPUT_LINES ? lines.slice(-MAX_OUTPUT_LINES).join("\n") : text;
  return byLines.length > MAX_OUTPUT_CHARS ? byLines.slice(-MAX_OUTPUT_CHARS) : byLines;
}

export interface RunTestsToolOptions {
  /** The appPath (composer root) of the one worktree this tool is allowed to run tests in. */
  readonly cwd: string;
  readonly pestBinary?: string;
  readonly timeoutMs?: number;
  /** The role's complete test-runner child env (workspace/roleEnv.ts); contains secrets, never returned to the model. */
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * A run_tests tool bound to exactly one worktree's appPath (never the string the model passes:
 * `cwd` is fixed at construction time, so an agent can only ever run the test suite it was built
 * for — Hunter's or Fixer's, never the other's). Seed and filter are both optional, using a full
 * JSON Schema (not the shorthand object map, whose every key is required) for that reason.
 */
export function createRunTestsTool(options: RunTestsToolOptions) {
  const runner = new PestRunner(options.pestBinary ? { pestBinary: options.pestBinary } : {});
  return tool({
    name: "run_tests",
    description:
      "Run the test suite. Pass seed to randomize order (reproducible), or filter to run one test only. Both are optional.",
    inputSchema: {
      type: "object",
      properties: { seed: { type: "number" }, filter: { type: "string" } },
      required: [],
      additionalProperties: false,
    },
    execute: async ({ seed, filter }: { seed?: number; filter?: string }) => {
      const result = await runner.run({
        cwd: options.cwd,
        ...(seed !== undefined ? { randomOrderSeed: seed } : {}),
        ...(filter ? { filter } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.env ? { env: options.env } : {}),
      });
      const failing = result.cases.filter((testCase) => testCase.status === "failed" || testCase.status === "error");
      return {
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
        passed: result.cases.filter((testCase) => testCase.status === "passed").length,
        failed: failing.length,
        failingTests: failing.slice(0, 20).map((testCase) => ({ name: testCase.name, message: testCase.message ?? null })),
        output: boundOutput(result.output),
      };
    },
  });
}
