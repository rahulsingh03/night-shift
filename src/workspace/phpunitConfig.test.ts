import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stripServerOverrides, writeNightShiftPhpunitConfig } from "./phpunitConfig.js";

const SAMPLE_PHPUNIT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<phpunit>
    <php>
        <server name="APP_ENV" value="testing"/>
        <server name="DB_CONNECTION" value="mysql"/>
        <server name="DB_DATABASE" value="drop_testing"/>
        <server name="REDIS_DB" value="11" />
        <server name="QUEUE_CONNECTION" value="sync"/>
    </php>
</phpunit>
`;

describe("stripServerOverrides", () => {
  it("removes the named self-closing <server> tags and leaves everything else untouched", () => {
    const result = stripServerOverrides(SAMPLE_PHPUNIT_XML);
    expect(result).not.toContain("DB_DATABASE");
    expect(result).not.toContain("REDIS_DB");
    expect(result).toContain('name="APP_ENV"');
    expect(result).toContain('name="DB_CONNECTION"');
    expect(result).toContain('name="QUEUE_CONNECTION"');
  });

  it("removes a paired <server>...</server> form too", () => {
    const xml = '<php><server name="DB_DATABASE">drop_testing</server></php>';
    expect(stripServerOverrides(xml)).not.toContain("DB_DATABASE");
  });

  it("is a no-op when the key is not present", () => {
    const xml = '<php><server name="APP_ENV" value="testing"/></php>';
    expect(stripServerOverrides(xml)).toBe(xml);
  });

  it("only strips the keys it is given", () => {
    const result = stripServerOverrides(SAMPLE_PHPUNIT_XML, ["DB_DATABASE"]);
    expect(result).not.toContain("DB_DATABASE");
    expect(result).toContain("REDIS_DB"); // not in the override list this time
  });
});

describe("writeNightShiftPhpunitConfig", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-phpunit-config-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes phpunit.nightshift.xml with the overrides stripped, alongside the original", () => {
    const appPath = join(dir, "app");
    mkdirSync(appPath, { recursive: true });
    writeFileSync(join(appPath, "phpunit.xml"), SAMPLE_PHPUNIT_XML, "utf8");

    const destPath = writeNightShiftPhpunitConfig(appPath);
    expect(destPath).toBe(join(appPath, "phpunit.nightshift.xml"));
    const written = readFileSync(destPath!, "utf8");
    expect(written).not.toContain("DB_DATABASE");
    expect(written).not.toContain("REDIS_DB");

    // the original is untouched
    expect(readFileSync(join(appPath, "phpunit.xml"), "utf8")).toBe(SAMPLE_PHPUNIT_XML);
  });

  it("returns null and writes nothing when there is no phpunit.xml to copy from", () => {
    const appPath = join(dir, "no-phpunit-here");
    mkdirSync(appPath, { recursive: true });
    expect(writeNightShiftPhpunitConfig(appPath)).toBeNull();
    expect(existsSync(join(appPath, "phpunit.nightshift.xml"))).toBe(false);
  });
});
