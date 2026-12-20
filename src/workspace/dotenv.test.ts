import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseDotenv, readDotenvFile } from "./dotenv.js";

describe("parseDotenv", () => {
  it("parses KEY=VALUE lines, skipping blanks and comments", () => {
    const parsed = parseDotenv(
      ["# a comment", "", "APP_KEY=base64:abc123", "DB_CONNECTION=mysql", "  ", "NOT_A_LINE"].join("\n")
    );
    expect(parsed).toEqual({ APP_KEY: "base64:abc123", DB_CONNECTION: "mysql" });
  });

  it("strips one layer of matching double or single quotes", () => {
    const parsed = parseDotenv(['MAIL_FROM_ADDRESS="hello@example.com"', "APP_NAME='Drop'"].join("\n"));
    expect(parsed).toEqual({ MAIL_FROM_ADDRESS: "hello@example.com", APP_NAME: "Drop" });
  });

  it("keeps an empty value as an empty string, not absent", () => {
    expect(parseDotenv("DB_HOST=")).toEqual({ DB_HOST: "" });
  });

  it("ignores a line with no '=' and a key-less '='", () => {
    expect(parseDotenv(["no-equals-sign", "=value-with-no-key"].join("\n"))).toEqual({});
  });
});

describe("readDotenvFile", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-dotenv-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns {} when the file does not exist, instead of throwing", () => {
    expect(readDotenvFile(join(dir, "missing.env"))).toEqual({});
  });

  it("reads and parses an existing file", () => {
    const path = join(dir, ".env");
    writeFileSync(path, "APP_KEY=secret\n", "utf8");
    expect(readDotenvFile(path)).toEqual({ APP_KEY: "secret" });
  });
});
