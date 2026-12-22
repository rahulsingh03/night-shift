import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnWithTimeout } from "../testrunner/spawnWithTimeout.js";
import { gitInWorktree, gitOnTarget } from "./git.js";
import { resetWorktree } from "./gitOps.js";
import { createWorktree, removeWorktree } from "./isolation.js";
import { assertUnderWorkRoot, configureWorkRoot, ConfinementError } from "./workRoot.js";

function rawGit(args: readonly string[], cwd: string): string {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("work root confinement of git and spawned processes", () => {
  let dir: string;
  let work: string;
  let outer: string;

  /** `outer` stands for the night-shift checkout: a git repo that contains .work. */
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "nightshift-workroot-")));
    outer = join(dir, "night-shift");
    work = join(outer, ".work");
    mkdirSync(join(work, "fixer"), { recursive: true });
    rawGit(["init", "-q"], outer);
    writeFileSync(join(outer, "file.txt"), "committed\n", "utf8");
    rawGit(["add", "file.txt"], outer);
    rawGit(["-c", "user.email=t@t.local", "-c", "user.name=T", "commit", "-qm", "init"], outer);
    configureWorkRoot(work);
  });

  afterEach(() => {
    configureWorkRoot(tmpdir());
    delete process.env.GIT_DIR;
    rmSync(dir, { recursive: true, force: true });
  });

  it("accepts only the work root and what is really below it", () => {
    symlinkSync(dir, join(work, "way-out"));
    expect(assertUnderWorkRoot(join(work, "fixer"))).toBe(join(work, "fixer"));
    for (const bad of [outer, dir, `${work}-copy`, join(work, ".."), join(work, "way-out")]) {
      expect(() => assertUnderWorkRoot(bad)).toThrow(ConfinementError);
    }
  });

  it("spawnWithTimeout never starts a command outside the work root", async () => {
    const marker = join(dir, "ran");
    const args = ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`];
    const refused = await spawnWithTimeout(process.execPath, args, { cwd: outer, timeoutMs: 5_000 });
    expect(refused.exitCode).toBe(-1);
    expect(refused.output).toContain("[spawn refused]");
    expect(existsSync(marker)).toBe(false);
    expect((await spawnWithTimeout(process.execPath, args, { cwd: work, timeoutMs: 5_000 })).exitCode).toBe(0);
    expect(existsSync(marker)).toBe(true);
  });

  it("git refuses a cwd outside the work root", () => {
    expect(() => gitInWorktree(["status"], outer)).toThrow(ConfinementError);
    expect(() => resetWorktree(outer)).toThrow(ConfinementError);
  });

  it("a worktree that lost its .git fails instead of resetting the repo that contains .work", () => {
    writeFileSync(join(outer, "file.txt"), "my uncommitted work\n", "utf8");
    expect(() => resetWorktree(join(work, "fixer"))).toThrow(/not a git repository/);
    expect(rawGit(["status", "--short", "file.txt"], outer)).toBe("M file.txt");
  });

  it("an inherited GIT_DIR cannot point git at another repo", () => {
    process.env.GIT_DIR = join(outer, ".git");
    expect(() => gitInWorktree(["status"], join(work, "fixer"))).toThrow(/not a git repository/);
  });

  it("runs only an allow-listed few commands on the target, and puts worktrees only under the work root", () => {
    const head = rawGit(["rev-parse", "HEAD"], outer);
    expect(gitOnTarget(outer, ["rev-parse", "HEAD"])).toBe(head);
    for (const command of ["checkout", "reset", "clean", "commit", "push"]) {
      expect(() => gitOnTarget(outer, [command])).toThrow(/Refusing to run/);
    }
    expect(() => createWorktree(outer, join(dir, "elsewhere"), head)).toThrow(ConfinementError);
    const inside = join(work, "hunter");
    createWorktree(outer, inside, head);
    expect(gitInWorktree(["rev-parse", "HEAD"], inside)).toBe(head);
    expect(rawGit(["status", "--short", "--untracked-files=no"], outer)).toBe(""); // the target's own checkout is untouched
    removeWorktree(outer, inside);
    expect(existsSync(inside)).toBe(false);
  });

  it("every source file that can start a process uses the work root guard", () => {
    const src = fileURLToPath(new URL("..", import.meta.url));
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
    const spawners = files.filter((file) => readFileSync(join(src, file), "utf8").includes('from "node:child_process"'));
    expect(spawners.length).toBeGreaterThan(3);
    expect(spawners.filter((file) => !/assertUnderWorkRoot\(|workRoot\(\)/.test(readFileSync(join(src, file), "utf8")))).toEqual([]);
  });
});
