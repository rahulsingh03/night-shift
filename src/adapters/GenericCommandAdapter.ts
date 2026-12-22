import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseJUnitXml } from "../testrunner/junit.js";
import { truncateOutput } from "../testrunner/outputTruncation.js";
import { spawnWithTimeout } from "../testrunner/spawnWithTimeout.js";
import type { RunTestsOptions, TestRunResult } from "../testrunner/types.js";
import type { CheatPatterns, TestFrameworkAdapter, WorkerRole } from "./types.js";

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
/** The placeholder both templates receive: a fresh, per-run temp JUnit XML path. */
const DEFAULT_JUNIT_PATH_TEMPLATE = "{junitPath}";

function substitutePlaceholders(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (key in values ? (values[key] as string) : match));
}

/** No stack reliably exposes a named test's own source boundary from outside; the whole file stands in. */
function wholeFileAsTestBody(source: string, _testName: string): string {
  return source;
}

/** Deliberately coarse: covers common spellings across languages, not any one syntax precisely. */
export const GENERIC_CHEAT_PATTERNS: CheatPatterns = {
  extractTestBody: wholeFileAsTestBody,
  skipPattern: /\bskip\s*\(|\bxfail\b|\bmarkTestSkipped\b|\bpending\b/i,
  assertionPattern: /\bassert[a-z]*\s*\(|\bexpect\s*\(/gi,
  sleepOrRetryPattern: /\bsleep\s*\(|\busleep\s*\(|\bdelay\s*\(|\bsetTimeout\s*\(|\bretry\s*\(/gi,
};

export interface GenericCommandAdapterOptions {
  /** Shell command template; {filter} and {seed} are substituted (blank when not given). Run via "sh -c". */
  readonly testCommandTemplate: string;
  /** Path template the command writes JUnit XML to; defaults to "{junitPath}" (a fresh temp path per run). */
  readonly junitPathTemplate?: string;
  readonly timeoutMs?: number;
}

/**
 * A user-supplied test command stands in for a dedicated adapter: Night Shift runs the configured
 * template, substituting {filter} (one test's name, when isolating a single test) and {seed} (a
 * random-order seed, when the template's own command supports one), then reads the JUnit XML the
 * command is expected to have written. No stack knowledge is required beyond that one contract,
 * which is also why `detect()` for this adapter always returns false (see selectAdapter.ts):
 * nothing about an arbitrary repo can tell Night Shift which arbitrary command to run in it, so this
 * adapter is only ever chosen explicitly, via TARGET_ADAPTER=generic plus TARGET_TEST_COMMAND.
 */
export class GenericCommandAdapter implements TestFrameworkAdapter {
  readonly name = "generic";

  constructor(private readonly options: GenericCommandAdapterOptions) {}

  setup(_appPath: string): void {
    // The user's own command is responsible for its project's own dependencies; Night Shift never
    // runs an install it wasn't told the shape of.
  }

  async run(options: RunTestsOptions): Promise<TestRunResult> {
    const junitDir = mkdtempSync(join(tmpdir(), "nightshift-generic-junit-"));
    try {
      const placeholders: Record<string, string> = {
        junitPath: join(junitDir, "junit.xml"),
        filter: options.filter ?? "",
        seed: options.randomOrderSeed !== undefined ? String(options.randomOrderSeed) : "",
      };
      const command = substitutePlaceholders(this.options.testCommandTemplate, placeholders);
      const junitPathResolved = substitutePlaceholders(this.options.junitPathTemplate ?? DEFAULT_JUNIT_PATH_TEMPLATE, placeholders);
      const junitPath = isAbsolute(junitPathResolved) ? junitPathResolved : join(options.cwd, junitPathResolved);

      const started = Date.now();
      const { exitCode, timedOut, output, stdout, stderr } = await spawnWithTimeout(command, [], {
        cwd: options.cwd,
        timeoutMs: options.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        shell: true,
        ...(options.env ? { env: options.env } : {}),
      });
      const cases = readCases(junitPath);
      return {
        exitCode,
        timedOut,
        cases,
        output: truncateOutput(output),
        durationMs: Date.now() - started,
        command,
        stderr: truncateOutput(stderr),
        stdout: truncateOutput(stdout),
      };
    } finally {
      rmSync(junitDir, { recursive: true, force: true });
    }
  }

  describeTemplate(_cwd: string): string {
    return this.options.testCommandTemplate;
  }

  isolationEnv(_role: WorkerRole): Record<string, string> {
    return {}; // an arbitrary command's project owns its own isolation; Night Shift takes no position
  }

  cheatPatterns(): CheatPatterns {
    return GENERIC_CHEAT_PATTERNS;
  }

  /**
   * No universal "version" flag exists for an arbitrary operator-supplied command, so there is
   * nothing stack-neutral to probe; the operator is responsible for the command's own correctness.
   * Always ok, rather than blocking a legitimate run on a check this adapter cannot meaningfully
   * perform.
   */
  checkAvailable(_appPath: string): Promise<{ readonly ok: boolean; readonly detail: string }> {
    return Promise.resolve({ ok: true, detail: "generic command: no startup smoke test (operator-supplied command)." });
  }
}

/** The command may die before writing JUnit XML (crash, timeout, wrong path); treat that as no cases. */
function readCases(junitPath: string): TestRunResult["cases"] {
  try {
    return parseJUnitXml(readFileSync(junitPath, "utf8"));
  } catch {
    return [];
  }
}

export function createGenericCommandAdapter(options: GenericCommandAdapterOptions): GenericCommandAdapter {
  return new GenericCommandAdapter(options);
}
