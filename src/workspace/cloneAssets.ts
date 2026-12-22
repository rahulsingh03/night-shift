import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

/** Copies `source` to `dest` (dest must not exist yet). Test injection point. */
export type CloneCopy = (source: string, dest: string) => void;

export interface CloneAssetsOptions {
  readonly targetRepoPath: string;
  /** The role's worktree root; every relative path lands at the same relative place inside it. */
  readonly worktreePath: string;
  /** TARGET_CLONE_PATHS, already validated relative by loadConfig. */
  readonly clonePaths: readonly string[];
  readonly platform?: NodeJS.Platform;
  readonly copy?: CloneCopy;
}

export interface CloneAssetsResult {
  /** Newly cloned into the worktree. */
  readonly cloned: readonly string[];
  /** Already a real (non-symlink) copy in the worktree; left as is. */
  readonly reused: readonly string[];
  /** Listed but absent from the target repo: a warning, never an error. */
  readonly missing: readonly string[];
  /** Tracked by git, so the worktree checkout already has it: nothing to clone. */
  readonly tracked: readonly string[];
}

// Resolved through PATH by design (same reasoning as isolation.ts's runGit): a fixed binary with
// caller-built arguments, never model or user text.
function runCommand(command: string, args: readonly string[], cwd?: string): string {
  return execFileSync(command, args, { encoding: "utf8", ...(cwd ? { cwd } : {}) }).trim();
}

/** `cp -Rc` (APFS copy-on-write clone) on macOS, plain `cp -R` elsewhere. Never a symlink. */
export function defaultCloneCopy(platform: NodeJS.Platform = process.platform): CloneCopy {
  return (source, dest) => {
    runCommand("cp", [platform === "darwin" ? "-Rc" : "-R", source, dest]);
  };
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** True when git tracks the path (or anything under it) in the target repo. */
function isTracked(targetRepoPath: string, relPath: string): boolean {
  return runCommand("git", ["ls-files", "--", relPath], targetRepoPath).length > 0;
}

/**
 * Clones each TARGET_CLONE_PATHS entry that exists in the target repo but is untracked or ignored
 * (so `git worktree add` never brought it, e.g. built frontend assets in backend/public/build) into
 * the worktree at the same relative path. A real copy every time, never a symlink: a leftover
 * symlink at the destination is removed and replaced. Idempotent: an existing real copy is reused.
 * Throws if a path resolves outside the target repo or the worktree.
 */
export function cloneTargetAssets(options: CloneAssetsOptions): CloneAssetsResult {
  const copy = options.copy ?? defaultCloneCopy(options.platform);
  const result = { cloned: [] as string[], reused: [] as string[], missing: [] as string[], tracked: [] as string[] };
  for (const relPath of options.clonePaths) {
    const source = resolve(options.targetRepoPath, relPath);
    const dest = resolve(options.worktreePath, relPath);
    if (!isInside(resolve(options.targetRepoPath), source) || !isInside(resolve(options.worktreePath), dest)) {
      throw new Error(`TARGET_CLONE_PATHS entry "${relPath}" resolves outside the target repo or the worktree.`);
    }
    if (!existsSync(source)) {
      result.missing.push(relPath);
      continue;
    }
    if (isTracked(options.targetRepoPath, relPath)) {
      result.tracked.push(relPath);
      continue;
    }
    if (existsSync(dest) || isDanglingSymlink(dest)) {
      if (!lstatSync(dest).isSymbolicLink()) {
        result.reused.push(relPath);
        continue;
      }
      rmSync(dest);
    }
    mkdirSync(dirname(dest), { recursive: true });
    copy(source, dest);
    if (!existsSync(dest) || lstatSync(dest).isSymbolicLink()) {
      throw new Error(`Cloning "${relPath}" into ${options.worktreePath} did not produce a real copy.`);
    }
    result.cloned.push(relPath);
  }
  return result;
}

function isDanglingSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

