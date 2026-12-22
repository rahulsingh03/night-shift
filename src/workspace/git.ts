import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { assertUnderWorkRoot, workRoot } from "./workRoot.js";

/** All Night Shift may run against the target repo itself: two reads, and its list of worktrees. */
const TARGET_COMMANDS: ReadonlySet<string> = new Set(["rev-parse", "ls-files", "worktree"]);

/** Inherited (e.g. from a git hook), these would point git at some other repo whatever its cwd is. */
const REDIRECTING_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE"];

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of REDIRECTING_VARS) delete env[name];
  // A worktree that lost its .git must fail, not fall back to the repo .work sits in (Night Shift's own).
  env.GIT_CEILING_DIRECTORIES = workRoot();
  return env;
}

// Resolved through PATH by design: git's install location varies, and driving the operator's own git
// is this project's job. Arguments are fixed flags or values built here, never raw model text.
function execGit(args: readonly string[], cwd: string): string {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", args, { cwd: assertUnderWorkRoot(cwd), encoding: "utf8", env: gitEnv() }).trim();
}

/** Runs git inside one of Night Shift's worktrees. */
export function gitInWorktree(args: readonly string[], worktreePath: string): string {
  return execGit(args, worktreePath);
}

/**
 * Runs one of {@link TARGET_COMMANDS} on the target repo. Its cwd is still the work root: the repo is
 * named with --git-dir, so git never treats the target's checkout as its working tree.
 */
export function gitOnTarget(targetRepoPath: string, args: readonly string[]): string {
  if (!TARGET_COMMANDS.has(args[0] ?? "")) {
    throw new Error(`Refusing to run "git ${args[0] ?? ""}" on the target repo; only ${[...TARGET_COMMANDS].join(", ")} are allowed.`);
  }
  return execGit([`--git-dir=${join(targetRepoPath, ".git")}`, ...args], workRoot());
}
