import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * phpunit.xml <server> entries that must come from this worktree's .env.testing instead, so two
 * worktrees never collide. Laravel's dotenv loading is immutable: it never overwrites a value
 * phpunit.xml already set via <server>, so without this step DB_DATABASE and REDIS_DB would stay
 * pinned to Drop's own single shared test database and Redis DB 11 no matter what .env.testing says.
 */
export const DEFAULT_OVERRIDE_KEYS = ["DB_DATABASE", "REDIS_DB"] as const;

/** Removes every <server name="KEY" .../> (self-closing or paired) for the given keys. */
export function stripServerOverrides(xml: string, keys: readonly string[] = DEFAULT_OVERRIDE_KEYS): string {
  let result = xml;
  for (const key of keys) {
    const selfClosing = new RegExp(`[ \\t]*<server\\s+name="${key}"[^>]*/>\\s*\\n?`, "g");
    const paired = new RegExp(`[ \\t]*<server\\s+name="${key}"[^>]*>[\\s\\S]*?</server>\\s*\\n?`, "g");
    result = result.replace(paired, "").replace(selfClosing, "");
  }
  return result;
}

/**
 * Writes phpunit.nightshift.xml beside the target's own phpunit.xml inside a worktree's app
 * directory: an exact copy with the colliding <server> overrides stripped. Returns null (and
 * writes nothing) when the worktree has no phpunit.xml to copy from, so a caller without a real
 * Laravel app (e.g. a test fixture) degrades cleanly instead of throwing.
 */
export function writeNightShiftPhpunitConfig(
  appPath: string,
  keys: readonly string[] = DEFAULT_OVERRIDE_KEYS
): string | null {
  const sourcePath = join(appPath, "phpunit.xml");
  if (!existsSync(sourcePath)) return null;
  const stripped = stripServerOverrides(readFileSync(sourcePath, "utf8"), keys);
  const destPath = join(appPath, "phpunit.nightshift.xml");
  writeFileSync(destPath, stripped, "utf8");
  return destPath;
}
