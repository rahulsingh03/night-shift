import { gitInWorktree as runGit } from "./git.js";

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

/**
 * Creates and checks out a new branch in the Fixer's worktree, from its current HEAD. A branch left
 * by an attempt that was cut off (no commit of its own yet) is reused; one holding commits is
 * somebody's fix, so git's "already exists" error stands.
 */
export function createFixBranch(worktreePath: string, testId: string): string {
  const branch = fixBranchName(testId);
  if (branchExists(worktreePath, branch) && runGit(["rev-parse", branch], worktreePath) === runGit(["rev-parse", "HEAD"], worktreePath)) {
    runGit(["checkout", branch], worktreePath);
    return branch;
  }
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

/**
 * Files Night Shift generates inside every worktree that are untracked (and, in the target repo,
 * often not gitignored either: drop2 ignores vendor/ but not the other two). A reset must never
 * delete them: run-20261222-075613's Fixer lost phpunit.nightshift.xml to a bare `git clean -fd`,
 * and every attempt after the first then failed with exit 2 before a single test ran.
 */
export const PRESERVED_WORKTREE_FILES = ["phpunit.nightshift.xml", ".env.testing", "vendor/"] as const;

/**
 * Discards every uncommitted change in the worktree, for a rejected/failed attempt: `git reset
 * --hard` for tracked files, then `git clean -fd` for untracked ones, with an explicit `-e` exclusion
 * for each {@link PRESERVED_WORKTREE_FILES} entry (a basename pattern, so it matches inside the app
 * subdirectory too). Never `-x`: ignored files (vendor/, the target's own caches) are left alone.
 */
export function resetWorktree(worktreePath: string, extraPreserved: readonly string[] = []): void {
  runGit(["reset", "--hard", "-q"], worktreePath);
  // extraPreserved: repo-relative TARGET_CLONE_PATHS entries, anchored at the worktree root.
  const exclusions = [...PRESERVED_WORKTREE_FILES, ...extraPreserved.map((path) => `/${path}`)].flatMap((path) => ["-e", path]);
  runGit(["clean", "-fd", ...exclusions], worktreePath);
}

/**
 * True when the worktree's HEAD is exactly `commit` and no tracked file is modified. Untracked
 * files are ignored on purpose: the generated phpunit.nightshift.xml / .env.testing are untracked.
 */
export function isCleanAtCommit(worktreePath: string, commit: string): boolean {
  return runGit(["rev-parse", "HEAD"], worktreePath) === commit && runGit(["status", "--porcelain", "--untracked-files=no"], worktreePath) === "";
}

export interface ChangedPaths {
  /** Tracked files that differ from `commit`, repo-relative. */
  readonly tracked: readonly string[];
  /** New untracked files (not ignored), repo-relative. */
  readonly untracked: readonly string[];
}

/** One of the files Night Shift itself writes into a worktree, never an agent's edit. */
function isGeneratedPath(path: string, extraPreserved: readonly string[]): boolean {
  const segments = path.split("/");
  const basename = segments.at(-1) ?? "";
  if (basename === "phpunit.nightshift.xml" || basename === ".env.testing" || segments.includes("vendor")) return true;
  return extraPreserved.some((preserved) => path === preserved || path.startsWith(`${preserved.replace(/\/$/, "")}/`));
}

/**
 * What changed in the worktree since `commit`: edited tracked files and new untracked ones, leaving
 * out the files Night Shift generates (phpunit.nightshift.xml, .env.testing, vendor/, TARGET_CLONE_PATHS).
 */
export function listChangedPaths(worktreePath: string, commit: string, extraPreserved: readonly string[] = []): ChangedPaths {
  const lines = (text: string): string[] => text.split("\n").filter((line) => line.length > 0 && !isGeneratedPath(line, extraPreserved));
  return {
    tracked: lines(runGit(["diff", "--name-only", commit], worktreePath)),
    untracked: lines(runGit(["ls-files", "--others", "--exclude-standard"], worktreePath)),
  };
}

/** Checks out a commit directly (detached HEAD), leaving whatever branch was checked out before. */
export function checkoutDetached(worktreePath: string, commit: string): void {
  runGit(["checkout", "--detach", commit], worktreePath);
}

export function branchExists(worktreePath: string, branch: string): boolean {
  return runGit(["branch", "--list", branch], worktreePath) !== "";
}

/**
 * Checks out a ref detached, overwriting untracked files in the way: commitAll's `git add -A` can put
 * the generated phpunit.nightshift.xml / .env.testing on a fix branch, and they are untracked elsewhere.
 * Only call it with nothing worth keeping in the worktree (see resetWorktree).
 */
export function forceCheckoutDetached(worktreePath: string, ref: string): void {
  runGit(["checkout", "--force", "--detach", ref], worktreePath);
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
export function abandonFixAttempt(
  worktreePath: string,
  baseCommit: string,
  branch: string,
  extraPreserved: readonly string[] = []
): void {
  resetWorktree(worktreePath, extraPreserved);
  checkoutDetached(worktreePath, baseCommit);
  deleteBranchIfExists(worktreePath, branch);
}
