import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJUnitXml } from "../testrunner/junit.js";
import { truncateOutput } from "../testrunner/outputTruncation.js";
import { spawnWithTimeout } from "../testrunner/spawnWithTimeout.js";
import type { RunTestsOptions, TestRunResult } from "../testrunner/types.js";
import type { CheatPatterns, TestFrameworkAdapter, WorkerRole } from "./types.js";

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_PYTEST_BINARY = "pytest";
/** Generous but bounded: a startup smoke test must never hang the whole run waiting on a broken binary. */
const SMOKE_TEST_TIMEOUT_MS = 15_000;

/**
 * Finds the body of one `def <testName>(...):` function by Python's own block rule (indentation,
 * not braces): the body is every following line indented further than the `def` line, up to the
 * first line indented at or below it. Decorator lines (`@pytest.mark.skip`, etc.) directly above
 * the `def`, at its own indentation, are included too, since that is where pytest's own skip
 * marker almost always lives.
 */
function extractPytestTestBody(source: string, testName: string): string | null {
  const escapedName = testName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const defPattern = new RegExp(`^(\\s*)def\\s+${escapedName}\\s*\\(`);
  const lines = source.split("\n");

  let defIndex = -1;
  let baseIndent = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const match = defPattern.exec(lines[i] ?? "");
    if (match) {
      defIndex = i;
      baseIndent = (match[1] ?? "").length;
      break;
    }
  }
  if (defIndex === -1) return null;

  let startIndex = defIndex;
  while (startIndex > 0) {
    const prevLine = lines[startIndex - 1] ?? "";
    const prevIndent = prevLine.length - prevLine.trimStart().length;
    if (prevLine.trim().startsWith("@") && prevIndent === baseIndent) {
      startIndex -= 1;
    } else {
      break;
    }
  }

  const bodyLines: string[] = lines.slice(startIndex, defIndex + 1);
  for (let i = defIndex + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      bodyLines.push(line);
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (indent <= baseIndent) break;
    bodyLines.push(line);
  }
  return bodyLines.join("\n");
}

/** pytest/unittest's own syntax for skipping, asserting, and sleeping/retrying. */
export const PYTEST_CHEAT_PATTERNS: CheatPatterns = {
  extractTestBody: extractPytestTestBody,
  skipPattern: /@pytest\.mark\.skip|pytest\.skip\s*\(|\bxfail\b|\.skipTest\s*\(/,
  assertionPattern: /\bassert\b|\bpytest\.raises\s*\(|->assertEqual\s*\(|\bself\.assert[A-Za-z]*\s*\(/g,
  sleepOrRetryPattern: /\btime\.sleep\s*\(|\bsleep\s*\(|@retry|\bretry\s*\(/g,
};

/** True when `appPath` looks like a pytest project: a pytest/tool.pytest config section, or a conftest.py. */
export function detectPytest(targetRepoPath: string, appSubdir: string): boolean {
  const appPath = join(targetRepoPath, appSubdir);
  if (existsSync(join(appPath, "pytest.ini"))) return true;
  if (existsSync(join(appPath, "conftest.py"))) return true;
  if (existsSync(join(appPath, "pyproject.toml"))) {
    const contents = readFileSync(join(appPath, "pyproject.toml"), "utf8");
    if (contents.includes("[tool.pytest")) return true;
  }
  if (existsSync(join(appPath, "setup.cfg"))) {
    const contents = readFileSync(join(appPath, "setup.cfg"), "utf8");
    if (contents.includes("[tool:pytest]")) return true;
  }
  return false;
}

export interface PytestAdapterOptions {
  /** Defaults to "pytest" resolved through PATH; set to e.g. "python3 -m pytest" if that is not on PATH. */
  readonly pytestBinary?: string;
  readonly timeoutMs?: number;
}

/**
 * A pytest adapter: Hunter and Verifier work against it end-to-end (detect, run, parse, classify,
 * re-confirm). One known gap, reported rather than silently accepted: the Fixer locates a failing
 * test's source file by `fixer/classFilePath.ts`'s PSR-4 mapping, which is PHP-namespace-specific
 * and does not understand pytest's dotted module `classname` — fixing a confirmed-flaky Python test
 * currently falls through to `no_source_file` until that lookup also becomes adapter-aware.
 */
export class PytestAdapter implements TestFrameworkAdapter {
  readonly name = "pytest";

  constructor(private readonly options: PytestAdapterOptions = {}) {}

  setup(_appPath: string): void {
    // No per-worktree `pip install`, matching the Pest adapter's own no-install design: Night
    // Shift never runs a dependency install inside a worktree without separate operator approval.
  }

  async run(options: RunTestsOptions): Promise<TestRunResult> {
    const junitDir = mkdtempSync(join(tmpdir(), "nightshift-pytest-junit-"));
    const junitPath = join(junitDir, "junit.xml");
    try {
      const args = this.buildArgs(options, junitPath);
      const binary = this.resolveBinary();
      const started = Date.now();
      const { exitCode, timedOut, output, stdout, stderr } = await spawnWithTimeout(binary, args, {
        cwd: options.cwd,
        timeoutMs: options.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ...(options.env ? { env: options.env } : {}),
      });
      const cases = readCases(junitPath);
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
   * A fast startup smoke test ("pytest --version") so a missing binary or wrong cwd aborts the
   * whole run with one clear message before any worker starts.
   */
  async checkAvailable(appPath: string): Promise<{ readonly ok: boolean; readonly detail: string }> {
    const binary = this.resolveBinary();
    const { exitCode, output } = await spawnWithTimeout(binary, ["--version"], { cwd: appPath, timeoutMs: SMOKE_TEST_TIMEOUT_MS });
    if (exitCode === 0) return { ok: true, detail: truncateOutput(output.trim(), 500) };
    return { ok: false, detail: `"${binary} --version" in ${appPath} exited ${exitCode}: ${truncateOutput(output, 500)}` };
  }

  describeTemplate(_cwd: string): string {
    return `${this.resolveBinary()} --junitxml=<junit.xml> [-p randomly --randomly-seed=<seed>] [-k <test>]`;
  }

  private resolveBinary(): string {
    return this.options.pytestBinary ?? DEFAULT_PYTEST_BINARY;
  }

  private buildArgs(options: RunTestsOptions, junitPath: string): string[] {
    const args = [`--junitxml=${junitPath}`];
    if (options.randomOrderSeed !== undefined) {
      // Requires the pytest-randomly plugin in the target project; Night Shift does not install it
      // (see setup()'s no-install rule). Without it, pytest ignores this flag and runs in declared order.
      args.push("-p", "randomly", `--randomly-seed=${options.randomOrderSeed}`);
    }
    if (options.filter) args.push("-k", options.filter);
    return args;
  }

  isolationEnv(_role: WorkerRole): Record<string, string> {
    return {};
  }

  cheatPatterns(): CheatPatterns {
    return PYTEST_CHEAT_PATTERNS;
  }
}

/** The process may die before writing junit.xml (crash, timeout, missing binary); treat that as no cases. */
function readCases(junitPath: string): TestRunResult["cases"] {
  try {
    return parseJUnitXml(readFileSync(junitPath, "utf8"));
  } catch {
    return [];
  }
}

export function createPytestAdapter(options: PytestAdapterOptions = {}): PytestAdapter {
  return new PytestAdapter(options);
}
