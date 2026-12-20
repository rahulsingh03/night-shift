import { existsSync, readFileSync } from "node:fs";

/**
 * A minimal, dependency-free .env parser: KEY=VALUE per line, blank lines and #-comments skipped,
 * one optional layer of matching quotes stripped. Good enough for reading Drop's own .env to copy
 * a handful of values (APP_KEY, DB_CONNECTION) into each worktree's .env.testing; it is never used
 * to write back to the target repo's own .env.
 */
export function parseDotenv(contents: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!key) continue;
    let value = line.slice(eq + 1).trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2);
    if (quoted) value = value.slice(1, -1);
    result[key] = value;
  }
  return result;
}

/** Reads and parses a .env-style file; returns {} if it does not exist (never throws on absence). */
export function readDotenvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  return parseDotenv(readFileSync(path, "utf8"));
}
