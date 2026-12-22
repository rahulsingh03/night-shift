import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cloneTargetAssets } from "./cloneAssets.js";

function git(args: readonly string[], cwd: string): string {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const fakeCopy = (source: string, dest: string): void => cpSync(source, dest, { recursive: true });

describe("cloneTargetAssets (TARGET_CLONE_PATHS)", () => {
  let root: string;
  let target: string;
  let worktree: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-clone-"));
    target = join(root, "target");
    worktree = join(root, "worktree");
    mkdirSync(join(target, "backend", "public"), { recursive: true });
    writeFileSync(join(target, ".gitignore"), "backend/public/build/\n", "utf8");
    writeFileSync(join(target, "backend", "public", "index.php"), "<?php\n", "utf8");
    git(["init", "-q"], target);
    git(["add", "."], target);
    git(["-c", "user.email=t@t.local", "-c", "user.name=T", "commit", "-q", "-m", "init"], target);
    // ignored build output, like drop2's backend/public/build
    mkdirSync(join(target, "backend", "public", "build", "assets"), { recursive: true });
    writeFileSync(join(target, "backend", "public", "build", "manifest.json"), "{}\n", "utf8");
    // untracked but not ignored
    writeFileSync(join(target, "backend", "local.cfg"), "x=1\n", "utf8");
    mkdirSync(worktree, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("clones ignored and untracked paths as real copies; skips tracked; reports missing", () => {
    const result = cloneTargetAssets({
      targetRepoPath: target,
      worktreePath: worktree,
      clonePaths: ["backend/public/build", "backend/local.cfg", "backend/public/index.php", "backend/nope"],
      copy: fakeCopy,
    });

    expect(result.cloned).toEqual(["backend/public/build", "backend/local.cfg"]);
    expect(result.tracked).toEqual(["backend/public/index.php"]);
    expect(result.missing).toEqual(["backend/nope"]);
    const build = join(worktree, "backend", "public", "build");
    expect(lstatSync(build).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(build, "manifest.json"), "utf8")).toBe("{}\n");
    // an independent copy: a write in the worktree never reaches the target repo
    writeFileSync(join(build, "worktree-only.txt"), "w\n", "utf8");
    expect(existsSync(join(target, "backend", "public", "build", "worktree-only.txt"))).toBe(false);
  });

  it("is idempotent: a second call reuses the existing real copy", () => {
    const options = { targetRepoPath: target, worktreePath: worktree, clonePaths: ["backend/public/build"], copy: fakeCopy };
    cloneTargetAssets(options);
    expect(cloneTargetAssets(options)).toMatchObject({ cloned: [], reused: ["backend/public/build"] });
  });

  it("replaces a leftover symlink with a real copy, never keeping a link into the target", () => {
    mkdirSync(join(worktree, "backend", "public"), { recursive: true });
    symlinkSync(join(target, "backend", "public", "build"), join(worktree, "backend", "public", "build"), "dir");

    const result = cloneTargetAssets({ targetRepoPath: target, worktreePath: worktree, clonePaths: ["backend/public/build"], copy: fakeCopy });

    expect(result.cloned).toEqual(["backend/public/build"]);
    expect(lstatSync(join(worktree, "backend", "public", "build")).isSymbolicLink()).toBe(false);
  });

  it("refuses a path that escapes the repo", () => {
    expect(() =>
      cloneTargetAssets({ targetRepoPath: target, worktreePath: worktree, clonePaths: ["../outside"], copy: fakeCopy })
    ).toThrow(/outside the target repo/);
  });

  it("uses the real cp by default and still produces a real directory", () => {
    const result = cloneTargetAssets({ targetRepoPath: target, worktreePath: worktree, clonePaths: ["backend/public/build"] });
    expect(result.cloned).toEqual(["backend/public/build"]);
    expect(lstatSync(join(worktree, "backend", "public", "build")).isDirectory()).toBe(true);
  });
});
