import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJUnitXml } from "./junit.js";
import { truncateOutput } from "./outputTruncation.js";
import { spawnWithTimeout } from "./spawnWithTimeout.js";
import type { RunTestsOptions, TestRunResult } from "./types.js";

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
/** Written next to phpunit.xml in every worktree's appPath by workspace/phpunitConfig.ts. */
export const NIGHTSHIFT_PHPUNIT_CONFIG = "phpunit.nightshift.xml";
/** Generous but bounded: a startup smoke test must never hang the whole run waiting on a broken binary. */
const SMOKE_TEST_TIMEOUT_MS = 15_000;

export interface PestRunnerOptions {
  /** Path to the pest binary; defaults to "vendor/bin/pest" resolved against each run's cwd. */
  readonly pestBinary?: string;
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
      const binary = this.resolveBinary(options.cwd);
      const started = Date.now();
      const { exitCode, timedOut, output, stdout, stderr } = await spawnWithTimeout(binary, args, {
        cwd: options.cwd,
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ...(options.env ? { env: options.env } : {}),
      });
      const cases = this.readCases(junitPath);
      return {
        exitCode,
        timedOut,
        cases,
        output: truncateOutput(output),
        durationMs: Date.now() - started,
        command: `${binary} ${args.join(" ")}`,
        stderr: truncateOutput(stderr),
        stdout: truncateOutput(stdout),
      };
    } finally {
      rmSync(junitDir, { recursive: true, force: true });
    }
  }

  /**
   * A fast startup smoke test ("pest --version") so a missing binary, wrong cwd, or broken PATH
   * aborts the whole run with one clear message before any worker ever starts, instead of the
   * Hunter/Fixer loop discovering it one near-instant failed round at a time.
   */
  async checkAvailable(cwd: string): Promise<{ readonly ok: boolean; readonly detail: string }> {
    const binary = this.resolveBinary(cwd);
    const { exitCode, output } = await spawnWithTimeout(binary, ["--version"], { cwd, timeoutMs: SMOKE_TEST_TIMEOUT_MS });
    if (exitCode === 0) return { ok: true, detail: truncateOutput(output.trim(), 500) };
    return { ok: false, detail: `"${binary} --version" in ${cwd} exited ${exitCode}: ${truncateOutput(output, 500)}` };
  }

  /** The command run() executes; full-suite rounds add the seed part, isolated ones the filter part. */
  describeTemplate(cwd: string): string {
    return `${this.resolveBinary(cwd)} ${this.buildArgs({ cwd }, "<junit.xml>").join(" ")} [--order-by=random --random-order-seed=<seed>] [--filter=<test>]`;
  }

  private resolveBinary(cwd: string): string {
    return this.pestBinary ?? join(cwd, "vendor", "bin", "pest");
  }

  private buildArgs(options: RunTestsOptions, junitPath: string): string[] {
    // Always the generated per-worktree config: the target's own phpunit.xml pins DB_DATABASE and
    // REDIS_DB via <server>, which beat any env var, so running without this would put every role
    // on the target's single shared test database.
    const args = ["--colors=never", `--configuration=${join(options.cwd, NIGHTSHIFT_PHPUNIT_CONFIG)}`, "--log-junit", junitPath];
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
