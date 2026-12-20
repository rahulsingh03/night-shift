import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { tool } from "@future-agi/omega-core";
import { assertWritablePath, resolveSandboxedPath } from "./pathSandbox.js";

/** Per the brief's rule: never put a whole file into a prompt. Matches EventLog/PestRunner's cap. */
const MAX_CONTENT_CHARS = 20_000;

function truncate(text: string): string {
  return text.length > MAX_CONTENT_CHARS
    ? `${text.slice(0, MAX_CONTENT_CHARS)}\n… [truncated; ${text.length - MAX_CONTENT_CHARS} more chars]`
    : text;
}

/**
 * A read-only read_file tool sandboxed to `root` (a role's worktree). Every agent gets one of
 * these; neither Hunter nor Fixer is ever given a tool that can read outside its own worktree.
 */
export function createReadFileTool(root: string) {
  return tool({
    name: "read_file",
    description: "Read a text file's content, given a path relative to the worktree root. Read-only.",
    inputSchema: { path: "string" },
    annotations: { readOnly: true },
    execute: ({ path }: { path: string }) => {
      const target = resolveSandboxedPath(root, path);
      const info = statSync(target);
      if (!info.isFile()) throw new Error(`"${path}" is not a regular file.`);
      return { path, content: truncate(readFileSync(target, "utf8")) };
    },
  });
}

/**
 * A write_file tool sandboxed to `root`, refusing .git/, vendor/, node_modules/ and any .env*
 * file (see assertWritablePath). Given only to the Fixer; the Hunter has no write tool at all.
 */
export function createWriteFileTool(root: string) {
  return tool({
    name: "write_file",
    description:
      "Write a text file's full content, given a path relative to the worktree root. Creates parent " +
      "directories as needed. Refuses .git/, vendor/, node_modules/ and any .env* file.",
    inputSchema: { path: "string", content: "string" },
    execute: ({ path, content }: { path: string; content: string }) => {
      const target = assertWritablePath(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, "utf8");
      return { path, bytesWritten: Buffer.byteLength(content, "utf8") };
    },
  });
}
