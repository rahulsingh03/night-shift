import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { assertUnderWorkRoot } from "../workspace/workRoot.js";

/** The only git commands the report runs, all read-only. */
const READ_COMMANDS: ReadonlySet<string> = new Set(["show", "rev-parse", "for-each-ref"]);

/** Inherited (e.g. from a git hook), these would point git at some other repo. */
const REDIRECTING_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE"];

/** Files Night Shift writes into each worktree for its own test runs; never part of a fix, and `.env*` can hold a password. */
export function isGeneratedPath(path: string): boolean {
  const name = basename(path);
  return name === "phpunit.nightshift.xml" || name.startsWith(".env");
}

/** A test file by its folder (tests/, test/) or a common test file name. */
export function isTestPath(path: string): boolean {
  return /(^|\/)(tests?|__tests__)\//i.test(path) || /(Test\.php|_test\.py|\.test\.[jt]s|\.spec\.[jt]s)$/.test(path) || /(^|\/)test_[^/]*\.py$/.test(path);
}

export interface ChangedFile {
  readonly status: string;
  readonly path: string;
}

/** What the report reads from the target repo. Null results mean "not there" (e.g. a deleted branch). */
export interface TargetGit {
  tipOf(branch: string): string | null;
  changedFiles(commit: string): readonly ChangedFile[] | null;
  patch(commit: string, paths: readonly string[]): string | null;
}

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of REDIRECTING_VARS) delete env[name];
  return env;
}

/** A repo's git directory: `.git` itself, or where a `.git` file (a worktree) points. Null when there is none. */
export function resolveGitDir(repoPath: string): string | null {
  const dotGit = join(repoPath, ".git");
  if (!existsSync(dotGit)) return null;
  if (statSync(dotGit).isDirectory()) return dotGit;
  const line = readFileSync(dotGit, "utf8").split("\n").find((text) => text.startsWith("gitdir:"));
  const pointer = line?.slice("gitdir:".length).trim();
  if (!pointer) return null;
  return isAbsolute(pointer) ? pointer : resolve(repoPath, pointer);
}

function runGit(gitDir: string, args: readonly string[], cwd: string): string {
  if (!READ_COMMANDS.has(args[0] ?? "")) throw new Error(`Refusing to run "git ${args[0] ?? ""}" for the report; only read commands are allowed.`);
  // Resolved through PATH by design, as everywhere else in Night Shift; arguments are built here.
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", [`--git-dir=${gitDir}`, ...args], {
    // Our own temp copy, never the target's checkout: the repo is named with --git-dir.
    cwd: assertUnderWorkRoot(cwd),
    encoding: "utf8",
    env: gitEnv(),
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/**
 * Read-only access to the target repo's branches and commits, by --git-dir so git never treats its
 * checkout as a working tree. `cwd` is any folder of ours (the report's temp copy). Null without a repo.
 */
export function openTargetGit(targetRepoPath: string, cwd: string): TargetGit | null {
  const gitDir = resolveGitDir(targetRepoPath);
  if (gitDir === null) return null;
  const attempt = (args: readonly string[]): string | null => {
    try {
      return runGit(gitDir, args, cwd);
    } catch {
      return null;
    }
  };
  // If git cannot run here at all, say "unavailable" rather than report every fix branch as missing.
  if (attempt(["rev-parse", "--git-dir"]) === null) return null;
  return {
    tipOf: (branch) => attempt(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`])?.trim() || null,
    changedFiles: (commit) => {
      const out = attempt(["show", "--no-color", "--no-ext-diff", "--no-renames", "--format=", "--name-status", commit]);
      if (out === null) return null;
      return out
        .split("\n")
        .filter((line) => line.includes("\t"))
        .map((line) => {
          const [status = "", ...rest] = line.split("\t");
          return { status, path: rest.join("\t") };
        });
    },
    patch: (commit, paths) => (paths.length === 0 ? "" : attempt(["show", "--no-color", "--no-ext-diff", "--no-renames", "--format=", commit, "--", ...paths])),
  };
}

/** Night Shift's own HEAD, for the footer; null when it is not a git checkout. */
export function nightShiftHead(nightShiftRoot: string, cwd: string): string | null {
  const gitDir = resolveGitDir(nightShiftRoot);
  if (gitDir === null) return null;
  try {
    return runGit(gitDir, ["rev-parse", "HEAD"], cwd).trim() || null;
  } catch {
    return null;
  }
}
