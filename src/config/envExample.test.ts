import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { modelKeyEnvVar } from "../supervisor/modelKey.js";
import { loadConfig, NIGHTSHIFT_PACKAGE_ROOT } from "./env.js";
import { looksLikeSecret } from "./secrets.js";

const TEMPLATE = readFileSync(join(NIGHTSHIFT_PACKAGE_ROOT, ".env.example"), "utf8");
/** Every NAME=value line in order, commented out or not. */
const SETTING_LINE = /^(?:# ?)?([A-Z][A-Z0-9_]*)=(.*)$/;
const LINES = TEMPLATE.split("\n");
const SETTINGS = LINES.flatMap((line) => {
  const match = SETTING_LINE.exec(line);
  return match ? [{ name: match[1]!, value: match[2]! }] : [];
});

describe(".env.example", () => {
  it("contains nothing that looks like a real key, commented out or not", () => {
    expect(SETTINGS.length).toBeGreaterThan(20);
    expect(SETTINGS.filter(({ value }) => looksLikeSecret(value)).map(({ name }) => name)).toEqual([]);
    // Every other line whole. In a setting line NAME=value would read as one long token.
    expect(LINES.filter((line) => !SETTING_LINE.test(line) && looksLikeSecret(line))).toEqual([]);
  });

  it("has every required setting uncommented, and is a valid config as it stands", () => {
    const active = parseEnv(TEMPLATE) as NodeJS.ProcessEnv;
    expect(Object.keys(active)).toEqual(
      expect.arrayContaining([
        "OMEGA_MODEL", "TARGET_REPO_PATH", "TARGET_APP_SUBDIR", "NIGHTSHIFT_DB_HOST", "NIGHTSHIFT_DB_PORT",
        "NIGHTSHIFT_DB_USERNAME", "NIGHTSHIFT_DB_PASSWORD", "NIGHTSHIFT_REDIS_HOST", "NIGHTSHIFT_REDIS_PORT",
      ])
    );
    expect(Object.values(active).every((value) => value !== "")).toBe(true);
    expect(() => loadConfig(active)).not.toThrow();
  });

  it.each(["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY"])("shows %s commented out, right after its OMEGA_MODEL format", (key) => {
    expect(TEMPLATE).toMatch(new RegExp(`^# ${key}=`, "m"));
    const previous = SETTINGS[SETTINGS.findIndex(({ name }) => name === key) - 1]!;
    expect(previous.name).toBe("OMEGA_MODEL");
    expect(modelKeyEnvVar(previous.value)).toBe(key);
  });
});

describe("looksLikeSecret", () => {
  // Assembled at run time, so secret scanners do not flag this file.
  const body = "a1B2c3D4".repeat(4);
  it.each([["sk", "-short"], ["sk", `-ant-${body}`], ["AKIA", "EXAMPLE"], ["ghp", `_${body}`], ["", body], ["mysql://u:", body]])("flags %s...", (prefix, rest) => {
    expect(looksLikeSecret(prefix + rest)).toBe(true);
  });

  it.each(["your-openai-api-key", "/absolute/path/to/target-repo", "anthropic:claude-sonnet-5-5", "127.0.0.1", "task-runner"])("accepts %s", (value) => {
    expect(looksLikeSecret(value)).toBe(false);
  });
});
