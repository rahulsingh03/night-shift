import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  abandonFixAttempt,
  checkoutDetached,
  commitAll,
  createFixBranch,
  deleteBranchIfExists,
  fixBranchName,
  hasUncommittedChanges,
  readFileAtCommit,
  resetWorktree,
  slugify,
} from "./gitOps.js";

// Test-only helper for a fixture repo; same PATH-by-design reasoning as isolation.ts's runGit.
function git(args: readonly string[], cwd: string): string {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createFixtureRepo(root: string): string {
  const repoPath = join(root, "fixture-repo");
  git(["init", "-q", repoPath], root);
  writeFileSync(join(repoPath, "App.php"), "<?php // original\n", "utf8");
  git(["add", "."], repoPath);
  git(["-c", "user.email=t@t.local", "-c", "user.name=T", "commit", "-q", "-m", "initial"], repoPath);
  return repoPath;
}

describe("slugify", () => {
  it("lowercases and replaces non-alphanumerics with single hyphens", () => {
    expect(slugify("Tests\\Feature\\FooTest::it does a thing (expired)")).toBe(
      "tests-feature-footest-it-does-a-thing-expired"
    );
  });

  it("trims leading/trailing hyphens", () => {
    expect(slugify("::leading and trailing::")).toBe("leading-and-trailing");
  });

  it("falls back to 'task' for an empty or all-symbol input", () => {
    expect(slugify("::::")).toBe("task");
    expect(slugify("")).toBe("task");
  });

  it("caps length at 60 characters", () => {
    const long = "a".repeat(100);
    expect(slugify(long).length).toBe(60);
  });
});

describe("fixBranchName", () => {
  it("prefixes with nightshift/fix-", () => {
    expect(fixBranchName("Foo::bar")).toBe("nightshift/fix-foo-bar");
  });
});

describe("git ops against a real fixture repo", () => {
  let root: string;
  let repoPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-gitops-"));
    repoPath = createFixtureRepo(root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("creates and checks out the fix branch", () => {
    const branch = createFixBranch(repoPath, "Foo::bar");
    expect(branch).toBe("nightshift/fix-foo-bar");
    expect(git(["branch", "--show-current"], repoPath)).toBe(branch);
  });

  it("reuses a fix branch left by a cut-off attempt, but never one that holds a commit", () => {
    const base = git(["rev-parse", "HEAD"], repoPath);
    const branch = createFixBranch(repoPath, "Foo::bar");
    checkoutDetached(repoPath, base);
    expect(createFixBranch(repoPath, "Foo::bar")).toBe(branch);
    expect(git(["branch", "--show-current"], repoPath)).toBe(branch);

    writeFileSync(join(repoPath, "App.php"), "<?php // a finished fix\n", "utf8");
    commitAll(repoPath, "fix");
    const fix = git(["rev-parse", "HEAD"], repoPath);
    checkoutDetached(repoPath, base);
    expect(() => createFixBranch(repoPath, "Foo::bar")).toThrow(/already exists/);
    expect(git(["rev-parse", branch], repoPath)).toBe(fix);
  });

  it("reads a file's content as of a commit, unaffected by later working-tree edits", () => {
    const commit = git(["rev-parse", "HEAD"], repoPath);
    writeFileSync(join(repoPath, "App.php"), "<?php // edited\n", "utf8");
    expect(readFileAtCommit(repoPath, commit, "App.php")).toBe("<?php // original");
  });

  it("hasUncommittedChanges reflects the working tree accurately", () => {
    expect(hasUncommittedChanges(repoPath)).toBe(false);
    writeFileSync(join(repoPath, "App.php"), "<?php // edited\n", "utf8");
    expect(hasUncommittedChanges(repoPath)).toBe(true);
  });

  it("commitAll commits when there are changes and is a no-op otherwise", () => {
    expect(commitAll(repoPath, "no changes yet")).toBe(false);

    writeFileSync(join(repoPath, "App.php"), "<?php // fixed\n", "utf8");
    expect(commitAll(repoPath, "fix applied")).toBe(true);
    expect(hasUncommittedChanges(repoPath)).toBe(false);
    expect(git(["log", "-1", "--format=%s"], repoPath)).toBe("fix applied");
  });

  it("resetWorktree discards tracked edits and untracked files", () => {
    writeFileSync(join(repoPath, "App.php"), "<?php // bad edit\n", "utf8");
    writeFileSync(join(repoPath, "Scratch.php"), "<?php // untracked\n", "utf8");

    resetWorktree(repoPath);

    expect(git(["status", "--porcelain"], repoPath)).toBe("");
    expect(existsSync(join(repoPath, "Scratch.php"))).toBe(false);
  });

  it("resetWorktree never deletes phpunit.nightshift.xml, .env.testing or vendor/ (untracked, not ignored)", () => {
    mkdirSync(join(repoPath, "backend", "vendor"), { recursive: true });
    for (const file of ["phpunit.nightshift.xml", ".env.testing", join("vendor", "autoload.php")]) {
      writeFileSync(join(repoPath, "backend", file), "generated\n", "utf8");
    }
    writeFileSync(join(repoPath, "backend", "Scratch.php"), "<?php // untracked\n", "utf8");

    resetWorktree(repoPath);

    expect(existsSync(join(repoPath, "backend", "phpunit.nightshift.xml"))).toBe(true);
    expect(existsSync(join(repoPath, "backend", ".env.testing"))).toBe(true);
    expect(existsSync(join(repoPath, "backend", "vendor", "autoload.php"))).toBe(true);
    expect(existsSync(join(repoPath, "backend", "Scratch.php"))).toBe(false); // other untracked files still go
  });

  it("resetWorktree keeps extra preserved paths (TARGET_CLONE_PATHS) while cleaning other untracked files", () => {
    mkdirSync(join(repoPath, "backend", "public", "build"), { recursive: true });
    writeFileSync(join(repoPath, "backend", "public", "build", "manifest.json"), "{}\n", "utf8");
    writeFileSync(join(repoPath, "Scratch.php"), "<?php\n", "utf8");

    resetWorktree(repoPath, ["backend/public/build"]);

    expect(existsSync(join(repoPath, "backend", "public", "build", "manifest.json"))).toBe(true);
    expect(existsSync(join(repoPath, "Scratch.php"))).toBe(false);
  });

  it("checkoutDetached leaves HEAD detached at the given commit", () => {
    const commit = git(["rev-parse", "HEAD"], repoPath);
    createFixBranch(repoPath, "Foo::bar");
    checkoutDetached(repoPath, commit);
    expect(git(["branch", "--show-current"], repoPath)).toBe(""); // detached: no current branch
    expect(git(["rev-parse", "HEAD"], repoPath)).toBe(commit);
  });

  it("deleteBranchIfExists removes an existing branch and is a no-op for a missing one", () => {
    const commit = git(["rev-parse", "HEAD"], repoPath);
    createFixBranch(repoPath, "Foo::bar");
    checkoutDetached(repoPath, commit);

    deleteBranchIfExists(repoPath, "nightshift/fix-foo-bar");
    expect(git(["branch", "--list", "nightshift/fix-foo-bar"], repoPath)).toBe("");

    expect(() => deleteBranchIfExists(repoPath, "nightshift/fix-never-existed")).not.toThrow();
  });

  it("abandonFixAttempt resets, detaches to base, and removes the stale branch in one call", () => {
    const commit = git(["rev-parse", "HEAD"], repoPath);
    const branch = createFixBranch(repoPath, "Foo::bar");
    writeFileSync(join(repoPath, "App.php"), "<?php // a failed attempt's edit\n", "utf8");

    abandonFixAttempt(repoPath, commit, branch);

    expect(git(["status", "--porcelain"], repoPath)).toBe("");
    expect(git(["rev-parse", "HEAD"], repoPath)).toBe(commit);
    expect(git(["branch", "--list", branch], repoPath)).toBe("");

    // a second attempt can recreate the same branch cleanly
    expect(() => createFixBranch(repoPath, "Foo::bar")).not.toThrow();
  });
});
