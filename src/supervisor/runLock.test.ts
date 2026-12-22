import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { globalLockPath, RunLock, RunLockedError, runLockPath, type LockedProcess } from "./runLock.js";

describe.each([
  ["run lock", runLockPath, "run.lock"],
  ["global lock", globalLockPath, "night-shift.lock"],
])("RunLock as the %s", (_name, pathIn, fileName) => {
  let dir: string;
  let path: string;
  let worker: ChildProcess;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-lock-"));
    path = pathIn(dir);
    worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  });

  afterEach(() => {
    worker.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  const readLock = (): LockedProcess[] => JSON.parse(readFileSync(path, "utf8")) as LockedProcess[];
  const writeLock = (entries: readonly LockedProcess[]): void => writeFileSync(path, JSON.stringify(entries), "utf8");
  const killWorker = async (): Promise<void> => {
    const exited = new Promise((resolve) => worker.once("exit", resolve));
    worker.kill("SIGKILL");
    await exited;
  };

  it("refuses while the holder is alive, printing the holder's run id and pids, and leaves its lock alone", () => {
    const lock = RunLock.acquire(path, "run-1");
    lock.setWorker("hunter", worker.pid!);
    const held = readLock();
    expect(() => RunLock.acquire(path, "run-2")).toThrow(RunLockedError);
    expect(() => RunLock.acquire(path, "run-2")).toThrow(`already running run-1: supervisor pid ${process.pid}, hunter pid ${worker.pid}.`);
    expect(readLock()).toEqual(held);
    expect(readdirSync(dir)).toEqual([fileName]); // no temp file left behind
  });

  it("release frees it, but not while a worker is still alive", async () => {
    const lock = RunLock.acquire(path, "run-1");
    lock.setWorker("fixer", worker.pid!);
    lock.release();
    expect(() => RunLock.acquire(path, "run-2")).toThrow(`running run-1: fixer pid ${worker.pid}.`);

    await killWorker();
    RunLock.acquire(path, "run-2").release();
    expect(existsSync(path)).toBe(false);
  });

  it("ignores a stale lock whose processes are dead", async () => {
    await killWorker();
    writeLock([{ name: "supervisor", pid: worker.pid!, startedAt: null, runId: "run-1" }]);
    RunLock.acquire(path, "run-2");
    expect(readLock()).toMatchObject([{ name: "supervisor", pid: process.pid, runId: "run-2" }]);
    expect(readdirSync(dir)).toEqual([fileName]);
  });

  it("still honours a live lock written before locks carried a run id", () => {
    writeLock([{ name: "supervisor", pid: worker.pid!, startedAt: null }]);
    expect(() => RunLock.acquire(path, "run-1")).toThrow(`running run-1: supervisor pid ${worker.pid}.`);
  });

  it("ignores an unreadable lock", () => {
    writeFileSync(path, "{cut sho", "utf8");
    expect(() => RunLock.acquire(path, "run-1")).not.toThrow();
  });

  it("ignores a pid that now belongs to a different process", (test) => {
    const probe = RunLock.acquire(path, "run-1");
    // An OS sandbox can forbid ps; the lock then refuses on the pid alone, by design.
    if (readLock()[0]!.startedAt === null) {
      worker.kill("SIGKILL"); // afterEach does not run for a test skipped from inside
      test.skip();
    }
    probe.release();
    writeLock([{ name: "supervisor", pid: worker.pid!, startedAt: "2020-01-01T00:00:00.000Z", runId: "run-1" }]);
    RunLock.acquire(path, "run-2");
    expect(readLock().map((entry) => entry.pid)).toEqual([process.pid]);
  });
});
