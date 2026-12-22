import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TestFrameworkAdapter } from "../adapters/types.js";
import { checkWorkerContexts } from "./workerContextCheck.js";

/** Records every appPath checkAvailable was asked about; reports ok unless told otherwise. */
function recordingAdapter(seen: string[], ok = true): TestFrameworkAdapter {
  return {
    name: "fake",
    setup: () => undefined,
    run: () => Promise.reject(new Error("not used")),
    isolationEnv: () => ({}),
    cheatPatterns: () => {
      throw new Error("not used");
    },
    checkAvailable: (appPath: string) => {
      seen.push(appPath);
      return Promise.resolve({ ok, detail: ok ? "fake 1.0" : "fake --version exited 1" });
    },
  };
}

describe("checkWorkerContexts (startup smoke test in the worker's own context)", () => {
  let root: string;
  let packageRoot: string;
  let expectedAppPaths: { hunter: string; fixer: string };
  const baseEnv = { TARGET_REPO_PATH: "/target", NIGHTSHIFT_FAKE_MODEL: "1", TARGET_APP_SUBDIR: "backend" };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-workerctx-"));
    packageRoot = join(root, "night-shift");
    expectedAppPaths = {
      hunter: join(packageRoot, ".work", "hunter", "backend"),
      fixer: join(packageRoot, ".work", "fixer", "backend"),
    };
    mkdirSync(expectedAppPaths.hunter, { recursive: true });
    mkdirSync(expectedAppPaths.fixer, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("regression: a relative NIGHTSHIFT_WORK_ROOT yields the same absolute cwd the supervisor prepared, and runs the check there", async () => {
    const seen: string[] = [];
    const results = await checkWorkerContexts({
      childEnv: { ...baseEnv, NIGHTSHIFT_WORK_ROOT: ".work" },
      runId: "run-1",
      expectedAppPaths,
      nightShiftRoot: packageRoot,
      adapter: recordingAdapter(seen),
    });

    expect(results.every((r) => r.ok)).toBe(true);
    expect(seen).toEqual([expectedAppPaths.hunter, expectedAppPaths.fixer]);
    for (const result of results) expect(result.workerAppPath.startsWith("/")).toBe(true);
  });

  it("fails when the worker would resolve its cwd somewhere other than the prepared workspace", async () => {
    const seen: string[] = [];
    const results = await checkWorkerContexts({
      childEnv: { ...baseEnv, NIGHTSHIFT_WORK_ROOT: join(root, "somewhere-else") },
      runId: "run-1",
      expectedAppPaths,
      nightShiftRoot: packageRoot,
      adapter: recordingAdapter(seen),
    });

    expect(results.every((r) => !r.ok)).toBe(true);
    expect(results[0]!.detail).toContain("is not the prepared workspace");
    expect(seen).toEqual([]); // never even ran the framework from the wrong place
  });

  it("reports the adapter's own failure from the worker's cwd", async () => {
    const results = await checkWorkerContexts({
      childEnv: { ...baseEnv, NIGHTSHIFT_WORK_ROOT: ".work" },
      runId: "run-1",
      expectedAppPaths,
      nightShiftRoot: packageRoot,
      adapter: recordingAdapter([], false),
    });

    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.detail).toContain("exited 1");
  });
});
