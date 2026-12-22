import { existsSync } from "node:fs";
import { join } from "node:path";
import { NIGHTSHIFT_PACKAGE_ROOT } from "./env.js";

/**
 * Loads Night Shift's own repo-root .env into process.env with Node's built-in
 * process.loadEnvFile(), so the CLI works the same however it is launched (npm script, node dist,
 * tsx). Real environment variables always win: any key already set before the call is restored
 * afterwards, whatever the file says. A missing file is not an error. Returns the path loaded, or
 * null. Called only from CLI entry points (never from main()), so tests never read a real .env.
 */
export function loadRepoDotenv(path: string = join(NIGHTSHIFT_PACKAGE_ROOT, ".env")): string | null {
  if (!existsSync(path)) return null;
  const before = { ...process.env };
  process.loadEnvFile(path);
  for (const [key, value] of Object.entries(before)) {
    if (value !== undefined) process.env[key] = value;
  }
  return path;
}
