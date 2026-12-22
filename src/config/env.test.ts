import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, NIGHTSHIFT_PACKAGE_ROOT, NightShiftConfigError } from "./env.js";

const MODEL = "openai:gpt-4o-mini";
const TARGET_PATH = "/Users/example/programs/drop2";
const OTHER_TARGET_PATH = "/x";

const BASE_ENV = {
  OMEGA_MODEL: MODEL,
  TARGET_REPO_PATH: TARGET_PATH,
};

describe("loadConfig", () => {
  it("loads required values and applies every documented default", () => {
    const config = loadConfig({ ...BASE_ENV });
    expect(config.omegaModel).toBe(MODEL);
    expect(config.targetRepoPath).toBe(TARGET_PATH);
    expect(config.runHours).toBe(6);
    expect(config.maxUsd).toBe(5);
    expect(config.dbPrefix).toBe("nightshift_test_");
    expect(config.cachePrefix).toBe("nightshift_cache_");
    expect(config.redisPrefix).toBe("nightshift:");
    expect(config.queuePrefix).toBe("nightshift_queue_");
    expect(config.queueDbPath).toBe(join(NIGHTSHIFT_PACKAGE_ROOT, ".omega-state", "nightshift.sqlite"));
    expect(config.fakeModel).toBe(false);
    expect(config.appSubdir).toBe("backend");
    expect(config.dbHost).toBe("127.0.0.1");
    expect(config.dbPort).toBe(3306);
    expect(config.redisHost).toBe("127.0.0.1");
    expect(config.redisPort).toBe(6379);
    expect(config.runsRoot).toBe(join(NIGHTSHIFT_PACKAGE_ROOT, "runs"));
    expect(config.workRoot).toBe(join(NIGHTSHIFT_PACKAGE_ROOT, ".work"));
    expect(config.nightShiftRoot).toBe(NIGHTSHIFT_PACKAGE_ROOT);
    expect(config.maxTokensPerTask).toBe(200_000);
    expect(config.targetAdapter).toBe("auto");
    expect(config.targetTestCommand).toBeUndefined();
    expect(config.targetJunitPath).toBeUndefined();
  });

  it("accepts a TARGET_ADAPTER override, and TARGET_TEST_COMMAND/TARGET_JUNIT_PATH for generic", () => {
    const config = loadConfig({
      ...BASE_ENV,
      TARGET_ADAPTER: "generic",
      TARGET_TEST_COMMAND: "npm test -- --junit {junitPath}",
      TARGET_JUNIT_PATH: "build/junit.xml",
    });
    expect(config.targetAdapter).toBe("generic");
    expect(config.targetTestCommand).toBe("npm test -- --junit {junitPath}");
    expect(config.targetJunitPath).toBe("build/junit.xml");
  });

  it("rejects an unrecognized TARGET_ADAPTER", () => {
    expect(() => loadConfig({ ...BASE_ENV, TARGET_ADAPTER: "dotnet" })).toThrow(NightShiftConfigError);
    expect(() => loadConfig({ ...BASE_ENV, TARGET_ADAPTER: "dotnet" })).toThrow(/TARGET_ADAPTER/);
  });

  it("max turns default to 20 (Omega's own default is 8) and can be set from 1 to 100", () => {
    expect(loadConfig({ ...BASE_ENV }).maxTurns).toBe(20);
    expect(loadConfig({ ...BASE_ENV, NIGHTSHIFT_MAX_TURNS: "40" }).maxTurns).toBe(40);
    for (const bad of ["0", "101", "2.5", "many"]) {
      expect(() => loadConfig({ ...BASE_ENV, NIGHTSHIFT_MAX_TURNS: bad })).toThrow(/NIGHTSHIFT_MAX_TURNS must be a whole number from 1 to 100/);
    }
  });

  it("output tokens default to 16384 and reasoning effort to the provider's own; both can be set", () => {
    expect(loadConfig({ ...BASE_ENV })).toMatchObject({ maxOutputTokens: 16_384, reasoningEffort: undefined });
    const config = loadConfig({ ...BASE_ENV, NIGHTSHIFT_MAX_OUTPUT_TOKENS: "32768", NIGHTSHIFT_REASONING_EFFORT: " Low " });
    expect(config).toMatchObject({ maxOutputTokens: 32_768, reasoningEffort: "low" });
  });

  it.each(["0", "32769", "1.5", "lots"])("rejects NIGHTSHIFT_MAX_OUTPUT_TOKENS=%s", (value) => {
    expect(() => loadConfig({ ...BASE_ENV, NIGHTSHIFT_MAX_OUTPUT_TOKENS: value })).toThrow(/NIGHTSHIFT_MAX_OUTPUT_TOKENS must be a whole number from 1 to 32768/);
  });

  it("rejects an unknown NIGHTSHIFT_REASONING_EFFORT", () => {
    expect(() => loadConfig({ ...BASE_ENV, NIGHTSHIFT_REASONING_EFFORT: "tiny" })).toThrow(/must be one of none, minimal, low, medium, high, xhigh/);
  });

  it("accepts a custom per-task token cap", () => {
    const config = loadConfig({ ...BASE_ENV, NIGHTSHIFT_MAX_TOKENS_PER_TASK: "50000" });
    expect(config.maxTokensPerTask).toBe(50_000);
  });

  it("accepts overrides for the app subdirectory and DB/Redis host:port", () => {
    const config = loadConfig({
      ...BASE_ENV,
      TARGET_APP_SUBDIR: "app",
      NIGHTSHIFT_DB_HOST: "db.local",
      NIGHTSHIFT_DB_PORT: "3307",
      NIGHTSHIFT_REDIS_HOST: "cache.local",
      NIGHTSHIFT_REDIS_PORT: "6380",
      NIGHTSHIFT_RUNS_ROOT: "custom-runs",
      NIGHTSHIFT_WORK_ROOT: "custom-work",
    });
    expect(config.appSubdir).toBe("app");
    expect(config.dbHost).toBe("db.local");
    expect(config.dbPort).toBe(3307);
    expect(config.redisHost).toBe("cache.local");
    expect(config.redisPort).toBe(6380);
    expect(config.runsRoot).toBe(join(NIGHTSHIFT_PACKAGE_ROOT, "custom-runs"));
    expect(config.workRoot).toBe(join(NIGHTSHIFT_PACKAGE_ROOT, "custom-work"));
  });

  it("regression: resolves relative workRoot/runsRoot/queueDbPath against the package root, never process.cwd()", () => {
    const packageRoot = join(tmpdir(), "nightshift-pkg-root");
    const config = loadConfig({ ...BASE_ENV, NIGHTSHIFT_WORK_ROOT: ".work", NIGHTSHIFT_RUNS_ROOT: "runs" }, packageRoot);
    expect(config.workRoot).toBe(join(packageRoot, ".work"));
    expect(config.runsRoot).toBe(join(packageRoot, "runs"));
    expect(config.queueDbPath).toBe(join(packageRoot, ".omega-state", "nightshift.sqlite"));
    expect(NIGHTSHIFT_PACKAGE_ROOT.startsWith("/")).toBe(true);
  });

  it("keeps an already-absolute path setting as is, regardless of the package root", () => {
    const absoluteWork = join(tmpdir(), "elsewhere", ".work");
    const config = loadConfig({ ...BASE_ENV, NIGHTSHIFT_WORK_ROOT: absoluteWork }, "/some/other/root");
    expect(config.workRoot).toBe(absoluteWork);
  });

  it("requires TARGET_REPO_PATH", () => {
    expect(() => loadConfig({ OMEGA_MODEL: MODEL })).toThrow(NightShiftConfigError);
    expect(() => loadConfig({ OMEGA_MODEL: MODEL })).toThrow(/TARGET_REPO_PATH/);
  });

  it("requires OMEGA_MODEL unless NIGHTSHIFT_FAKE_MODEL is set", () => {
    expect(() => loadConfig({ TARGET_REPO_PATH: OTHER_TARGET_PATH })).toThrow(/OMEGA_MODEL/);

    const fake = loadConfig({ TARGET_REPO_PATH: OTHER_TARGET_PATH, NIGHTSHIFT_FAKE_MODEL: "1" });
    expect(fake.fakeModel).toBe(true);
    expect(fake.omegaModel).toBeUndefined();
  });

  it("accepts an explicit RUN_HOURS and MAX_USD override", () => {
    const config = loadConfig({ ...BASE_ENV, RUN_HOURS: "8", MAX_USD: "12.5" });
    expect(config.runHours).toBe(8);
    expect(config.maxUsd).toBe(12.5);
  });

  it("rejects a non-numeric RUN_HOURS", () => {
    expect(() => loadConfig({ ...BASE_ENV, RUN_HOURS: "forever" })).toThrow(/RUN_HOURS/);
  });

  it("rejects a zero or negative MAX_USD", () => {
    expect(() => loadConfig({ ...BASE_ENV, MAX_USD: "0" })).toThrow(/MAX_USD/);
    expect(() => loadConfig({ ...BASE_ENV, MAX_USD: "-1" })).toThrow(/MAX_USD/);
  });

  it("uses custom isolation prefixes and queue db path when set", () => {
    const customQueueDbPath = join(tmpdir(), "nightshift-env-test", "custom.sqlite");
    const config = loadConfig({
      ...BASE_ENV,
      NIGHTSHIFT_DB_PREFIX: "custom_db_",
      NIGHTSHIFT_CACHE_PREFIX: "custom_cache_",
      NIGHTSHIFT_REDIS_PREFIX: "custom:",
      NIGHTSHIFT_QUEUE_PREFIX: "custom_queue_",
      NIGHTSHIFT_QUEUE_DB_PATH: customQueueDbPath,
    });
    expect(config.dbPrefix).toBe("custom_db_");
    expect(config.cachePrefix).toBe("custom_cache_");
    expect(config.redisPrefix).toBe("custom:");
    expect(config.queuePrefix).toBe("custom_queue_");
    expect(config.queueDbPath).toBe(customQueueDbPath);
  });

  it("treats NIGHTSHIFT_FAKE_MODEL=true the same as \"1\"", () => {
    expect(loadConfig({ TARGET_REPO_PATH: OTHER_TARGET_PATH, NIGHTSHIFT_FAKE_MODEL: "true" }).fakeModel).toBe(true);
    expect(loadConfig({ ...BASE_ENV, NIGHTSHIFT_FAKE_MODEL: "0" }).fakeModel).toBe(false);
  });
});
