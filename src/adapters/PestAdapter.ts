import { existsSync } from "node:fs";
import { join } from "node:path";
import { PestRunner } from "../testrunner/PestRunner.js";
import type { RunTestsOptions, TestRunResult } from "../testrunner/types.js";
import type { CheatPatterns, TestFrameworkAdapter, WorkerRole } from "./types.js";

/**
 * Finds the body of one Pest `it('<name>', function () { ... });` call (or the PHPUnit
 * `function test_name()` / `function it_...()` equivalent is not special-cased here, since Drop uses
 * Pest's closure style exclusively), by counting braces from the opening `{` that follows the call,
 * so a nested closure inside the body does not end the match early.
 */
function extractPestTestBody(source: string, testName: string): string | null {
  const match = findPestCall(source, testName);
  if (!match) return null;

  const braceOpen = source.indexOf("{", match.index);
  if (braceOpen === -1) return null;

  let depth = 0;
  for (let i = braceOpen; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      // Up to the end of the statement, so a call chained after the closure (a skip, say) counts too.
      if (depth === 0) {
        const end = source.indexOf(";", i);
        return source.slice(braceOpen, end === -1 ? i + 1 : end + 1);
      }
    }
  }
  return null; // unbalanced braces; treat as not found rather than guessing
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The test's call in the source, by the name Pest reports: `it('does x')` is reported as "it does x",
 * `test('does x')` as "does x". A dataset suffix (` with data set "..."`, ` with (...)`) is not in the source.
 */
function findPestCall(source: string, reportedName: string): RegExpExecArray | null {
  const names = [reportedName, reportedName.replace(/ with (?:data set .*|\(.*\))$/, "")];
  for (const name of new Set(names)) {
    const forms = [`(?:it|test)\\(\\s*(['"])${escapeRegExp(name)}\\1`];
    if (name.startsWith("it ")) forms.push(`it\\(\\s*(['"])${escapeRegExp(name.slice(3))}\\1`);
    for (const form of forms) {
      const match = new RegExp(form).exec(source);
      if (match) return match;
    }
  }
  return null;
}

/** Pest/PHPUnit's own syntax for skipping, asserting, and sleeping/retrying. */
export const PEST_CHEAT_PATTERNS: CheatPatterns = {
  extractTestBody: extractPestTestBody,
  skipPattern: /->skip\s*\(|->todo\s*\(|markTestSkipped|markTestIncomplete/,
  assertionPattern: /\bexpect\s*\(|->assert[A-Za-z]*\s*\(|\bassert[A-Za-z]*\s*\(/g,
  sleepOrRetryPattern: /\busleep\s*\(|\bsleep\s*\(|->retry\s*\(|\bretry\s*\(/g,
};

/**
 * True when `appPath` (TARGET_APP_SUBDIR inside the target repo) looks like a Pest/PHPUnit project:
 * a phpunit.xml/phpunit.xml.dist or a pest.php is enough on its own — composer.json is not required,
 * since a minimal fixture (or a repo that vendors PHPUnit another way) may not commit one.
 */
export function detectPest(targetRepoPath: string, appSubdir: string): boolean {
  const appPath = join(targetRepoPath, appSubdir);
  return (
    existsSync(join(appPath, "phpunit.xml")) ||
    existsSync(join(appPath, "phpunit.xml.dist")) ||
    existsSync(join(appPath, "pest.php"))
  );
}

export interface PestAdapterOptions {
  readonly targetRepoPath: string;
  readonly appSubdir: string;
  readonly pestBinary?: string;
}

/**
 * Night Shift's first and reference adapter: Drop's own stack (Laravel + Pest, which wraps
 * PHPUnit). `setup()` is a no-op here on purpose — `workspace/isolation.ts`'s
 * `setupIsolatedWorkspaces` already symlinks `vendor/` and generates `phpunit.nightshift.xml`
 * unconditionally for backward compatibility with every test and run that predates the adapter
 * interface, so wiring the identical calls through `setup()` too would just repeat them.
 */
export class PestAdapter implements TestFrameworkAdapter {
  readonly name = "pest";
  /** Kept for introspection/future use; setup() itself is a no-op (see the class doc above). */
  readonly targetRepoPath: string;
  readonly appSubdir: string;
  private readonly runner: PestRunner;

  constructor(options: PestAdapterOptions) {
    this.targetRepoPath = options.targetRepoPath;
    this.appSubdir = options.appSubdir;
    this.runner = new PestRunner(options.pestBinary ? { pestBinary: options.pestBinary } : {});
  }

  setup(_appPath: string): void {
    // See the class doc: workspace/isolation.ts already does this unconditionally for Pest.
  }

  run(options: RunTestsOptions): Promise<TestRunResult> {
    return this.runner.run(options);
  }

  describeTemplate(cwd: string): string {
    return this.runner.describeTemplate(cwd);
  }

  checkAvailable(appPath: string): Promise<{ readonly ok: boolean; readonly detail: string }> {
    return this.runner.checkAvailable(appPath);
  }

  isolationEnv(_role: WorkerRole): Record<string, string> {
    // The real per-role isolation (DB_DATABASE, REDIS_DB, CACHE_PREFIX, QUEUE_CONNECTION) is
    // computed by workspace/isolation.ts's worktreeEnv/writeEnvTesting, which predates this
    // interface and stays the source of truth for Drop. This is documentation-level metadata for
    // any caller that wants to know what this stack's isolation touches without reading Laravel's
    // own config files.
    return { CACHE_STORE: "redis" };
  }

  cheatPatterns(): CheatPatterns {
    return PEST_CHEAT_PATTERNS;
  }
}

export function createPestAdapter(options: PestAdapterOptions): PestAdapter {
  return new PestAdapter(options);
}
