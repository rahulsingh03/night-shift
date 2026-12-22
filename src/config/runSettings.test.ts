import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRun, loadRun, recordedSettings, resumeRun, saveRunSettings } from "../supervisor/RunStore.js";
import { loadConfig } from "./env.js";
import { resolveResumeSettings, runSettingsOf, workerEnv, type RecordedSettings } from "./runSettings.js";

const MODEL = "openai:gpt-4o-mini";
const REAL: RecordedSettings = { model: MODEL, fakeModel: false, maxUsd: 5, runHours: 6 };
const FAKE: RecordedSettings = { model: null, fakeModel: true, maxUsd: 5, runHours: 6 };

describe("resolveResumeSettings", () => {
  const resume = (recorded: RecordedSettings, env: NodeJS.ProcessEnv, override = false): ReturnType<typeof resolveResumeSettings> =>
    resolveResumeSettings("run-1", recorded, env, override);

  it("uses the recorded settings when nothing is set, or the same is", () => {
    const expected = { OMEGA_MODEL: MODEL, NIGHTSHIFT_FAKE_MODEL: "0", MAX_USD: "5", RUN_HOURS: "6" };
    for (const env of [{}, { OMEGA_MODEL: ` ${MODEL} `, MAX_USD: "5.0", RUN_HOURS: "6", NIGHTSHIFT_FAKE_MODEL: "0" }]) {
      const { env: resolved, overridden } = resume(REAL, env);
      expect(resolved).toMatchObject(expected);
      expect(overridden).toEqual([]);
    }
  });

  it("a fake run stays fake without the flag, even with a real model configured", () => {
    expect(resume(FAKE, { OMEGA_MODEL: MODEL }).env).toMatchObject({ NIGHTSHIFT_FAKE_MODEL: "1", OMEGA_MODEL: "" });
  });

  it.each([
    [REAL, { OMEGA_MODEL: "anthropic:claude-x" }, `OMEGA_MODEL ${MODEL} -> anthropic:claude-x`],
    [REAL, { NIGHTSHIFT_FAKE_MODEL: "1" }, "NIGHTSHIFT_FAKE_MODEL false -> true"],
    [FAKE, { NIGHTSHIFT_FAKE_MODEL: "0", OMEGA_MODEL: MODEL }, `NIGHTSHIFT_FAKE_MODEL true -> false; OMEGA_MODEL (none recorded) -> ${MODEL}`],
    [REAL, { MAX_USD: "50" }, "MAX_USD 5 -> 50"],
    [REAL, { RUN_HOURS: "12" }, "RUN_HOURS 6 -> 12"],
    [{ ...REAL, model: undefined }, { OMEGA_MODEL: MODEL }, `OMEGA_MODEL (none recorded) -> ${MODEL}`],
  ])("refuses a different current value and says how to go on; --override-model takes it (%#)", (recorded, env, change) => {
    expect(() => resume(recorded, env)).toThrow(change);
    expect(() => resume(recorded, env)).toThrow(/--override-model/);
    const { env: resolved, overridden } = resume(recorded, env, true);
    expect(resolved).toMatchObject(env);
    expect(overridden.join("; ")).toBe(change);
  });
});

describe("settings in run.json and in the workers' environment", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-settings-"));
    mkdirSync(join(dir, "target"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ TARGET_REPO_PATH: join(dir, "target"), OMEGA_MODEL: MODEL, MAX_USD: "7.5", RUN_HOURS: "0.25", ...extra });

  it("saves model, fakeModel, maxUsd and runHours, never the provider's key", () => {
    const providerKey = ["placeholder", "provider", "credential"].join("-");
    const config = loadConfig(env({ OPENAI_API_KEY: providerKey }), dir);
    createRun(config.runsRoot, { runId: "run-1", ...runSettingsOf(config), baseCommit: "abc", targetRepoPath: "/x" });
    expect(recordedSettings(loadRun(config.runsRoot, "run-1"))).toEqual({ model: MODEL, fakeModel: false, maxUsd: 7.5, runHours: 0.25 });
    expect(readFileSync(join(config.runsRoot, "run-1", "run.json"), "utf8")).not.toContain(providerKey);
  });

  it("an overridden budget and hours are saved, and the time left follows the new hours", () => {
    const now = new Date("2026-12-22T00:00:00.000Z");
    createRun(dir, { runId: "run-1", model: MODEL, fakeModel: false, maxUsd: 5, runHours: 1, baseCommit: "abc", targetRepoPath: "/x", now });
    saveRunSettings(dir, "run-1", { model: MODEL, fakeModel: false, maxUsd: 9, runHours: 2 });
    expect(resumeRun(dir, "run-1", now)).toMatchObject({ remainingHours: 2, record: { maxUsd: 9, runHours: 2, model: MODEL } });
  });

  it("a worker's own loadConfig arrives at exactly the supervisor's values, whatever else is in its environment", () => {
    const config = loadConfig(env({ NIGHTSHIFT_MAX_OUTPUT_TOKENS: "32768", NIGHTSHIFT_REASONING_EFFORT: "low" }), dir);
    const stale = { ...env(), NIGHTSHIFT_MAX_OUTPUT_TOKENS: "100", NIGHTSHIFT_REASONING_EFFORT: "high", MAX_USD: "1", RUN_HOURS: "99", OMEGA_MODEL: "openai:other", NIGHTSHIFT_FAKE_MODEL: "1", NIGHTSHIFT_WORK_ROOT: "elsewhere" };
    expect(loadConfig(workerEnv(config, stale, "run-1"), dir)).toEqual(config);
  });

  it("OMEGA_MODEL must be provider:model; a key pasted there is refused without being repeated", () => {
    const pasted = `${"s"}${"k-"}${"notarealkey"}`;
    for (const bad of ["gpt-4o-mini", "openai:gpt 4", pasted, `openai:${pasted}`]) {
      expect(() => loadConfig(env({ OMEGA_MODEL: bad }), dir)).toThrow(/provider:model/);
    }
    expect(() => loadConfig(env({ OMEGA_MODEL: pasted }), dir)).not.toThrow(pasted);
    for (const good of ["anthropic:claude-sonnet-5-5", "openrouter:anthropic/claude-sonnet-4-5-20250929", "openrouter:gemma-4-31b-it:free"]) {
      expect(loadConfig(env({ OMEGA_MODEL: good }), dir).omegaModel).toBe(good);
    }
  });

  it("refuses a work or runs folder inside the target or a protected repo", () => {
    const protectedRepo = join(dir, "protected");
    for (const name of ["NIGHTSHIFT_WORK_ROOT", "NIGHTSHIFT_RUNS_ROOT"]) {
      for (const repo of [join(dir, "target"), protectedRepo]) {
        expect(() => loadConfig(env({ PROTECTED_REPO_PATHS: protectedRepo, [name]: join(repo, "x") }), dir)).toThrow(new RegExp(`${name}.*refusing to start`));
      }
    }
  });
});
