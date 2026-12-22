import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRepoDotenv } from "./loadDotenv.js";

const KEYS = ["NIGHTSHIFT_DOTENV_TEST_A", "NIGHTSHIFT_DOTENV_TEST_B"];

describe("loadRepoDotenv", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-dotenv-"));
    for (const key of KEYS) delete process.env[key];
  });

  afterEach(() => {
    for (const key of KEYS) delete process.env[key];
    rmSync(dir, { recursive: true, force: true });
  });

  it("loads values from the file, while a real env var always wins", () => {
    const path = join(dir, ".env");
    writeFileSync(path, "NIGHTSHIFT_DOTENV_TEST_A=from-file\nNIGHTSHIFT_DOTENV_TEST_B=from-file\n", "utf8");
    process.env.NIGHTSHIFT_DOTENV_TEST_A = "from-shell";

    expect(loadRepoDotenv(path)).toBe(path);

    expect(process.env.NIGHTSHIFT_DOTENV_TEST_A).toBe("from-shell");
    expect(process.env.NIGHTSHIFT_DOTENV_TEST_B).toBe("from-file");
  });

  it("is a no-op when the file does not exist", () => {
    expect(loadRepoDotenv(join(dir, "missing.env"))).toBeNull();
  });
});
