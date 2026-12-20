import { execFileSync } from "node:child_process";

// Resolved through PATH by design: see isolation.ts's runGit for the same reasoning. Every
// argument here is either a fixed flag or a value this module itself built (a branch name derived
// by slugify, a commit sha, a repo-relative path), never raw user/model text passed straight
// through, so a PATH-injection or argument-injection reading does not apply.
function runGit(args: readonly string[], cwd: string): string {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Turns an arbitrary test id into a safe git branch segment: lowercase, [a-z0-9-] only. */
export function slugify(input: string): string {
  const collapsed = input.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  let start = 0;
  let end = collapsed.length;
  while (start < end && collapsed[start] === "-") start += 1;
  while (end > start && collapsed[end - 1] === "-") end -= 1;
  const slug = collapsed.slice(start, end);
  return slug.length > 0 ? slug.slice(0, 60) : "task";
}

/** The branch name for one Fixer task, per the brief: nightshift/fix-<slug>. */
export function fixBranchName(testId: string): string {
  return `nightshift/fix-${slugify(testId)}`;
}

/** Creates and checks out a new branch in the Fixer's worktree, from its current HEAD. */
export function createFixBranch(worktreePath: string, testId: string): string {
  const branch = fixBranchName(testId);
  runGit(["checkout", "-b", branch], worktreePath);
  return branch;
}

/** Reads one file's content as of a given commit, without touching the working tree. */
export function readFileAtCommit(worktreePath: string, commit: string, repoRelativePath: string): string {
  return runGit(["show", `${commit}:${repoRelativePath}`], worktreePath);
}

/** True if the worktree has any uncommitted change (staged or not), so a caller knows whether a commit is needed. */
export function hasUncommittedChanges(worktreePath: string): boolean {
  return runGit(["status", "--porcelain"], worktreePath).length > 0;
}

/** Stages everything and commits on the current branch; a no-op (returns false) when nothing changed. */
export function commitAll(worktreePath: string, message: string): boolean {
  if (!hasUncommittedChanges(worktreePath)) return false;
  runGit(["add", "-A"], worktreePath);
  runGit(
    ["-c", "user.email=nightshift@local", "-c", "user.name=Night Shift Fixer", "commit", "-q", "-m", message],
    worktreePath
  );
  return true;
}

/** Discards every uncommitted change in the worktree (tracked and untracked), for a rejected/failed attempt. */
export function resetWorktree(worktreePath: string): void {
  runGit(["checkout", "--", "."], worktreePath);
  runGit(["clean", "-fd"], worktreePath);
}

/** Checks out a commit directly (detached HEAD), leaving whatever branch was checked out before. */
export function checkoutDetached(worktreePath: string, commit: string): void {
  runGit(["checkout", "--detach", commit], worktreePath);
}

/** Force-deletes a local branch; a no-op (no throw) when it does not exist. */
export function deleteBranchIfExists(worktreePath: string, branch: string): void {
  try {
    runGit(["branch", "-D", branch], worktreePath);
  } catch {
    // the branch never existed (first attempt) or was already removed; nothing to do
  }
}

/**
 * Cleans up a failed fix attempt so the next one starts fresh: discards edits, returns to the
 * pinned base commit (detached), and removes the stale fix branch so it can be recreated.
 */
export function abandonFixAttempt(worktreePath: string, baseCommit: string, branch: string): void {
  resetWorktree(worktreePath);
  checkoutDetached(worktreePath, baseCommit);
  deleteBranchIfExists(worktreePath, branch);
}
