import { describe, expect, it } from "vitest";
import { buildRoleChildEnv, type RoleEnvConfig } from "./roleEnv.js";

const fakeCredential = ["not", "a", "real", "value"].join("-");

const CONFIG: RoleEnvConfig = {
  dbHost: "127.0.0.1",
  dbPort: 3306,
  redisHost: "127.0.0.1",
  redisPort: 6379,
  dbUsername: "nightshift",
  dbPassword: fakeCredential,
  dbPrefix: "nightshift_test_",
  cachePrefix: "nightshift_cache_",
  redisPrefix: "nightshift:",
  queuePrefix: "nightshift_queue_",
};

/** What a polluted parent env can look like: the target's own test DB and a root login. */
const POLLUTED_BASE: NodeJS.ProcessEnv = {
  PATH: "/usr/bin",
  DB_DATABASE: "drop_testing",
  DB_USERNAME: "root",
  REDIS_DB: "11",
  NIGHTSHIFT_DB_USERNAME: "nightshift",
  NIGHTSHIFT_DB_PASSWORD: fakeCredential,
};

describe("buildRoleChildEnv", () => {
  it("sets per-role DB name, credentials, host/port and distinct Redis DBs", () => {
    const hunter = buildRoleChildEnv("hunter", CONFIG, POLLUTED_BASE);
    const fixer = buildRoleChildEnv("fixer", CONFIG, POLLUTED_BASE);

    expect(hunter.DB_DATABASE).toBe("nightshift_test_hunter");
    expect(fixer.DB_DATABASE).toBe("nightshift_test_fixer");
    expect(hunter.DB_USERNAME).toBe("nightshift");
    expect(hunter.DB_PASSWORD).toBe(fakeCredential);
    expect(hunter.DB_HOST).toBe("127.0.0.1");
    expect(hunter.DB_PORT).toBe("3306");
    expect(hunter.REDIS_DB).not.toBe(fixer.REDIS_DB);
    expect(hunter.CACHE_PREFIX).not.toBe(fixer.CACHE_PREFIX);
    expect(hunter.REDIS_PREFIX).not.toBe(fixer.REDIS_PREFIX);
    expect(hunter.PATH).toBe("/usr/bin"); // non-DB env is still inherited
  });

  it("guard: no child env value ever contains the target's drop_testing database or root login", () => {
    for (const role of ["hunter", "fixer"] as const) {
      const env = buildRoleChildEnv(role, CONFIG, POLLUTED_BASE);
      for (const value of Object.values(env)) expect(value).not.toContain("drop_testing");
      expect(env.DB_USERNAME).not.toBe("root");
      expect(env.NIGHTSHIFT_DB_PASSWORD).toBeUndefined(); // only ever passed on as DB_PASSWORD
    }
  });

  it("omits DB_USERNAME/DB_PASSWORD when not configured, instead of inheriting the parent's", () => {
    const env = buildRoleChildEnv("hunter", { ...CONFIG, dbUsername: undefined, dbPassword: undefined }, POLLUTED_BASE);
    expect(env.DB_USERNAME).toBeUndefined();
    expect(env.DB_PASSWORD).toBeUndefined();
  });
});
