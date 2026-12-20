import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJUnitXml } from "./junit.js";
import type { RunTestsOptions, TestRunResult } from "./types.js";

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
/** The brief's rule: never put full suite output in a prompt. 20 KB, keeping the tail (the error). */
const MAX_OUTPUT_CHARS = 20_000;

function truncateOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return `… [truncated; showing the last ${MAX_OUTPUT_CHARS} of ${text.length} chars]\n${text.slice(-MAX_OUTPUT_CHARS)}`;
}

export interface PestRunnerOptions {
  /** Path to the pest binary; defaults to "vendor/bin/pest" resolved against each run's cwd. */
  readonly pestBinary?: string;
}

interface SpawnResult {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly output: string;
}

function spawnWithTimeout(command: string, args: readonly string[], cwd: string, timeoutMs: number): Promise<SpawnResult> {
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    let settled = false;

    const child = spawn(command, args, { cwd });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref();

    const settle = (result: SpawnResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.on("close", (code) => settle({ exitCode: code ?? -1, timedOut, output }));
    child.on("error", (error) => settle({ exitCode: -1, timedOut, output: `${output}\n[spawn error] ${error.message}` }));
  });
}

/**
 * Runs Drop's test suite (Pest, which wraps PHPUnit) inside a given worktree and parses the
 * result from PHPUnit's own --log-junit XML, never from the colored terminal text. Every call has
 * a timeout, per the brief's "a timeout on every external command" rule, and every call's combined
 * stdout/stderr is bounded to the last 20 KB before it is returned.
 */
export class PestRunner {
  private readonly pestBinary: string | undefined;

  constructor(options: PestRunnerOptions = {}) {
    this.pestBinary = options.pestBinary;
  }

  async run(options: RunTestsOptions): Promise<TestRunResult> {
    const junitDir = mkdtempSync(join(tmpdir(), "nightshift-junit-"));
    const junitPath = join(junitDir, "junit.xml");
    try {
      const args = this.buildArgs(options, junitPath);
      const binary = this.pestBinary ?? join(options.cwd, "vendor", "bin", "pest");
      const started = Date.now();
      const { exitCode, timedOut, output } = await spawnWithTimeout(
        binary,
        args,
        options.cwd,
        options.timeoutMs ?? DEFAULT_TIMEOUT_MS
      );
      const cases = this.readCases(junitPath);
      return { exitCode, timedOut, cases, output: truncateOutput(output), durationMs: Date.now() - started };
    } finally {
      rmSync(junitDir, { recursive: true, force: true });
    }
  }

  private buildArgs(options: RunTestsOptions, junitPath: string): string[] {
    const args = ["--colors=never", "--log-junit", junitPath];
    if (options.randomOrderSeed !== undefined) {
      args.push("--order-by=random", `--random-order-seed=${options.randomOrderSeed}`);
    }
    if (options.filter) args.push(`--filter=${options.filter}`);
    return args;
  }

  /** The process may die before writing junit.xml (crash, timeout, missing binary); treat that as no cases. */
  private readCases(junitPath: string): TestRunResult["cases"] {
    try {
      return parseJUnitXml(readFileSync(junitPath, "utf8"));
    } catch {
      return [];
    }
  }
}
