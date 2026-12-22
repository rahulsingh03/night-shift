import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunLock, RunLockedError, runLockPath, type LockedProcess } from "./runLock.js";

describe("RunLock", () => {
  let dir: string;
  let worker: ChildProcess;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-lock-"));
    worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  });

  afterEach(() => {
    worker.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  const readLock = (): LockedProcess[] => JSON.parse(readFileSync(runLockPath(dir), "utf8")) as LockedProcess[];

  it("refuses while the supervisor is alive, and naming a live worker, prints both pids", () => {
    const lock = RunLock.acquire(dir, "run-1");
    lock.setWorker("hunter", worker.pid!);
    expect(() => RunLock.acquire(dir, "run-1")).toThrow(RunLockedError);
    expect(() => RunLock.acquire(dir, "run-1")).toThrow(`supervisor pid ${process.pid}, hunter pid ${worker.pid}`);
    expect(readdirSync(dir)).toEqual(["run.lock"]); // no temp file left behind
  });

  it("release frees the run, but not while a worker is still alive", async () => {
    const lock = RunLock.acquire(dir, "run-1");
    lock.setWorker("fixer", worker.pid!);
    lock.release();
    expect(() => RunLock.acquire(dir, "run-1")).toThrow(new RegExp(`session: fixer pid ${worker.pid}\\.`));

    const exited = new Promise((resolve) => worker.once("exit", resolve));
    worker.kill("SIGKILL");
    await exited;
    RunLock.acquire(dir, "run-1").release();
    expect(existsSync(runLockPath(dir))).toBe(false);
  });

  it("ignores an unreadable lock", () => {
    writeFileSync(runLockPath(dir), "{cut sho", "utf8");
    expect(() => RunLock.acquire(dir, "run-1")).not.toThrow();
  });

  it("ignores a pid that now belongs to a different process", (test) => {
    const probe = RunLock.acquire(dir, "run-1");
    // An OS sandbox can forbid ps; the lock then refuses on the pid alone, by design.
    if (readLock()[0]!.startedAt === null) test.skip();
    probe.release();
    writeFileSync(runLockPath(dir), JSON.stringify([{ name: "supervisor", pid: worker.pid, startedAt: "2020-01-01T00:00:00.000Z" }]), "utf8");
    RunLock.acquire(dir, "run-1");
    expect(readLock().map((entry) => entry.pid)).toEqual([process.pid]);
  });
});
