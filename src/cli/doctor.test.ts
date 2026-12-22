import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModelProviderHttpError } from "@future-agi/omega-core";
import { modelKeyEnvVar } from "../supervisor/modelKey.js";
import { formatCheck, nodeVersionAtLeast, runDoctor, type CommandResult, type DoctorDeps } from "./doctor.js";

const secret = ["not", "a", "real", "value"].join("-");

describe("nightshift:doctor", () => {
  let root: string;
  let target: string;
  let mysqlEnvSeen: Readonly<Record<string, string>> | undefined;
  let mysqlArgsSeen: readonly string[] | undefined;
  let pinged: string[];

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "nightshift-doctor-")));
    target = join(root, "target");
    mkdirSync(target);
    mysqlEnvSeen = undefined;
    mysqlArgsSeen = undefined;
    pinged = [];
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function deps(overrides: { php?: CommandResult; mysql?: CommandResult; redis?: string | Error; node?: string; model?: Error } = {}): DoctorDeps {
    return {
      nodeVersion: overrides.node ?? "v22.18.0",
      mysqlProbeScript: "/probe.php",
      runCommand: (command, args, env) => {
        if (command === "php" && args[0] === "/probe.php") {
          mysqlEnvSeen = env;
          mysqlArgsSeen = args;
          return overrides.mysql ?? { status: 0, output: "OK login, create and drop of nightshift_test_probe" };
        }
        if (command === "php") return overrides.php ?? { status: 0, output: "PHP 8.4.0" };
        return { status: 0, output: `${command} 1.0` };
      },
      pingModel: (model) => {
        pinged.push(model);
        return overrides.model ? Promise.reject(overrides.model) : Promise.resolve();
      },
      redisPing: () => (overrides.redis instanceof Error ? Promise.reject(overrides.redis) : Promise.resolve(overrides.redis ?? "+PONG")),
    };
  }

  const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    TARGET_REPO_PATH: target,
    NIGHTSHIFT_FAKE_MODEL: "1",
    NIGHTSHIFT_DB_USERNAME: "nightshift",
    NIGHTSHIFT_DB_PASSWORD: secret,
    NIGHTSHIFT_WORK_ROOT: join(root, ".work"),
    ...extra,
  });

  it("passes every check when all dependencies are healthy", async () => {
    const checks = await runDoctor(env(), deps(), root);
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(checks.map((c) => c.name)).toEqual(["node", "git", "php", "composer", "target repo", "clone paths", "mysql", "redis", "work dir", "model key", "model call"]);
    expect(checks.at(-1)!.detail).toBe("skipped (fake-model)");
    expect(pinged).toEqual([]);
  });

  it("warns (never fails) when a TARGET_CLONE_PATHS entry is missing in the target repo", async () => {
    mkdirSync(join(target, "backend", "public", "build"), { recursive: true });
    const checks = await runDoctor(env({ TARGET_CLONE_PATHS: "backend/public/build,backend/missing" }), deps(), root);
    const clone = checks.find((c) => c.name === "clone paths")!;
    expect(clone.ok).toBe(true);
    expect(clone.warn).toBe(true);
    expect(clone.detail).toContain("backend/missing");
    expect(clone.detail).not.toContain("backend/public/build");
    expect(formatCheck(clone)).toMatch(/^WARN .*\n {6}hint: /);
  });

  it("passes MySQL credentials via env only, never argv, and never prints the password", async () => {
    const checks = await runDoctor(env(), deps({ mysql: { status: 1, output: `ERROR Access denied using ${secret}` } }), root);
    const mysql = checks.find((c) => c.name === "mysql")!;
    expect(mysql.ok).toBe(false);
    expect(mysql.detail).not.toContain(secret);
    expect(mysql.hint).toMatch(/nightshift/);
    expect(mysqlEnvSeen?.NIGHTSHIFT_DB_PASSWORD).toBe(secret);
    expect(mysqlArgsSeen?.join(" ")).not.toContain(secret);
    expect(checks.map(formatCheck).join("\n")).not.toContain(secret);
  });

  it("fails the config line when TARGET_REPO_PATH is protected", async () => {
    const checks = await runDoctor(env({ PROTECTED_REPO_PATHS: target }), deps(), root);
    const config = checks.find((c) => c.name === "config")!;
    expect(config.ok).toBe(false);
    expect(config.detail).toMatch(/protected repo/);
  });

  it("fails redis, old node, and a missing model key, each with a hint", async () => {
    const checks = await runDoctor(
      env({ NIGHTSHIFT_FAKE_MODEL: "0", OMEGA_MODEL: "openai:gpt-4o-mini", OPENAI_API_KEY: "" }),
      deps({ redis: new Error("connect ECONNREFUSED"), node: "v20.11.0" }),
      root
    );
    for (const name of ["node", "redis", "model key"]) {
      const check = checks.find((c) => c.name === name)!;
      expect(check.ok).toBe(false);
      expect(formatCheck(check)).toMatch(/^FAIL .*\n {6}hint: /);
    }
    expect(pinged).toEqual([]); // no key: nothing to call with
  });

  const realModel = { NIGHTSHIFT_FAKE_MODEL: "0", OMEGA_MODEL: "openai:gpt-4o-mini", OPENAI_API_KEY: secret };

  it("makes exactly one model call when the key is set", async () => {
    const checks = await runDoctor(env(realModel), deps(), root);
    expect(pinged).toEqual(["openai:gpt-4o-mini"]);
    expect(checks.at(-1)).toMatchObject({ name: "model call", ok: true, detail: "openai:gpt-4o-mini answered" });
  });

  it.each([
    [401, /rejected the API key \(HTTP 401\): OPENAI_API_KEY is missing, wrong or revoked/],
    [402, /requires payment \(HTTP 402\): the account behind OPENAI_API_KEY has no credit left/],
    [403, /refused access to openai:gpt-4o-mini \(HTTP 403\): the key in OPENAI_API_KEY/],
    [404, /openai:gpt-4o-mini failed: .*404/],
  ])("reports a %i from the provider clearly, never printing the key", async (status, message) => {
    const model = new ModelProviderHttpError(`Model provider openai failed: ${status} you sent ${secret}`, status);
    const checks = await runDoctor(env(realModel), deps({ model }), root);
    const call = checks.find((c) => c.name === "model call")!;
    expect(call.ok).toBe(false);
    expect(call.detail).toMatch(message);
    expect(formatCheck(call)).toMatch(/^FAIL .*\n {6}hint: /);
    expect(checks.map(formatCheck).join("\n")).not.toContain(secret);
  });

  it("parses versions and provider key names", () => {
    expect(nodeVersionAtLeast("v22.18.0")).toBe(true);
    expect(nodeVersionAtLeast("v23.0.1")).toBe(true);
    expect(nodeVersionAtLeast("v22.17.9")).toBe(false);
    expect(modelKeyEnvVar("anthropic:claude")).toBe("ANTHROPIC_API_KEY");
  });
});
