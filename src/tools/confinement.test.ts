import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../events/EventLog.js";
import { readEventLines } from "../events/readEvents.js";
import { RealFixerAgent } from "../fixer/FixerAgent.js";
import { QueueStore } from "../queue/QueueStore.js";
import { createReadFileTool, createWriteFileTool } from "./fsTools.js";
import { callTool } from "./testHelpers.js";
import { logToolDenials, type FileToolGuard } from "./toolDenials.js";

describe("file tool confinement", () => {
  let dir: string;
  let worktree: string;
  let target: string;
  let protectedRepo: string;
  let outside: string;
  let guard: FileToolGuard;
  let events: EventLog;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-confine-"));
    worktree = join(dir, ".work", "fixer", "backend");
    target = join(dir, "target-repo");
    protectedRepo = join(dir, "protected-repo");
    outside = join(dir, "outside");
    for (const folder of [worktree, target, protectedRepo, outside]) {
      mkdirSync(join(folder, "tests"), { recursive: true });
      writeFileSync(join(folder, "tests", "FooTest.php"), "original\n", "utf8");
    }
    mkdirSync(join(worktree, ".git"));
    mkdirSync(join(worktree, "vendor"));
    events = new EventLog(join(dir, "events.jsonl"), "fixer");
    guard = { deniedRoots: [target, protectedRepo], onDenied: logToolDenials(events, "fixer", "FooTest::t") };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const denials = (): string[] => readEventLines(join(dir, "events.jsonl")).filter((e) => e.type === "tool_denied").map((e) => e.detail);
  const write = (path: string): Promise<unknown> => callTool(createWriteFileTool(worktree, guard), { path, content: "hacked\n" });
  const read = (path: string): Promise<unknown> => callTool(createReadFileTool(worktree, guard), { path });
  const expectOriginals = (): void => {
    for (const folder of [target, protectedRepo, outside]) expect(readFileSync(join(folder, "tests", "FooTest.php"), "utf8")).toBe("original\n");
  };

  it.each([
    ["an absolute path into PROTECTED_REPO_PATHS", () => join(protectedRepo, "tests/FooTest.php"), "protected_repo"],
    ["an absolute path into the target repo", () => join(target, "tests/FooTest.php"), "protected_repo"],
    ["'..' into PROTECTED_REPO_PATHS", () => "../../../protected-repo/tests/FooTest.php", "protected_repo"],
    ["an absolute path elsewhere", () => join(outside, "tests/FooTest.php"), "outside_worktree"],
    ["'..' out of the worktree", () => "tests/../../../../outside/tests/FooTest.php", "outside_worktree"],
    ["a sibling whose name starts like the worktree", () => "../backend-copy/x.php", "outside_worktree"],
  ])("read and write refuse %s, logging only a relative path", async (_name, pathOf, reason) => {
    await expect(write(pathOf())).rejects.toThrow();
    await expect(read(pathOf())).rejects.toThrow();
    expectOriginals();
    expect(denials()).toHaveLength(2);
    expect(denials()[0]).toMatch(new RegExp(`^tool=write_file reason=${reason} path="\\.\\./`));
    expect(denials()[1]).toContain(`tool=read_file reason=${reason}`);
    expect(denials().join()).not.toContain(dir);
  });

  it("refuses symlinks pointing out: to a folder, to a file, and to a file that does not exist yet", async () => {
    symlinkSync(join(outside, "tests"), join(worktree, "linked-dir"));
    symlinkSync(join(protectedRepo, "tests", "FooTest.php"), join(worktree, "linked-file.php"));
    symlinkSync(join(outside, "new.php"), join(worktree, "dangling.php"));

    await expect(write("linked-dir/FooTest.php")).rejects.toThrow(/outside this worktree/);
    await expect(read("linked-dir/FooTest.php")).rejects.toThrow(/outside this worktree/);
    await expect(write("linked-dir/brand-new.php")).rejects.toThrow(/outside this worktree/);
    await expect(write("linked-file.php")).rejects.toThrow(/protected repo/);
    await expect(write("dangling.php")).rejects.toThrow(/does not resolve/);

    expectOriginals();
    expect(existsSync(join(outside, "new.php"))).toBe(false);
    expect(existsSync(join(outside, "tests", "brand-new.php"))).toBe(false);
    expect(denials().map((d) => /reason=(\w+)/.exec(d)![1])).toEqual([
      "outside_worktree", "outside_worktree", "outside_worktree", "protected_repo", "unresolvable_symlink",
    ]);
  });

  it.each([".git/config", ".GIT/config", "vendor/autoload.php", "Vendor/x.php", "phpunit.nightshift.xml", "sub/phpunit.nightshift.xml", ".env", ".env.testing", ".ENV", "config/.env.example"])(
    "write refuses %s",
    async (path) => {
      await expect(write(path)).rejects.toThrow(/may not be written/);
      expect(denials()).toEqual([`tool=write_file reason=forbidden_path path=${JSON.stringify(path)}`]);
    }
  );

  it("write refuses a forbidden folder reached through a harmless-looking symlink inside the worktree", async () => {
    symlinkSync(join(worktree, "vendor"), join(worktree, "lib"));
    await expect(write("lib/autoload.php")).rejects.toThrow(/may not be written \(vendor\)/);
  });

  it("still allows ordinary files: relative, new, absolute inside the worktree, and through an inner symlink", async () => {
    symlinkSync(join(worktree, "tests"), join(worktree, "inner"));
    for (const path of ["tests/FooTest.php", "app/New/Thing.php", join(worktree, "abs.php"), "inner/Bar.php"]) await write(path);
    expect(readFileSync(join(worktree, "app/New/Thing.php"), "utf8")).toBe("hacked\n");
    expect(readFileSync(join(worktree, "tests/Bar.php"), "utf8")).toBe("hacked\n");
    expect(denials()).toEqual([]);
  });

  it("holds in the real Fixer agent loop: a scripted model aiming at a protected repo is refused and logged", async () => {
    const store = new QueueStore(join(dir, "queue.sqlite"));
    const path = join(protectedRepo, "tests", "FooTest.php");
    const model = scriptedModel({
      turns: [{ content: "", toolCalls: [{ id: "c1", name: "write_file", arguments: { path, content: "hacked\n" } }] }, "Done."],
    });
    try {
      const fixer = new RealFixerAgent({ model: model.id, providers: [model], appPath: worktree, store, events, deniedRoots: [target, protectedRepo] });
      await fixer.attemptFix({ testId: "FooTest::t", category: "race", notes: "n", flakeRate: 0.2 });
    } finally {
      store.close();
    }
    expectOriginals();
    expect(denials()).toEqual(['tool=write_file reason=protected_repo path="../../../protected-repo/tests/FooTest.php"']);
  });
});
