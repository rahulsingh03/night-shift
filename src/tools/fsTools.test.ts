import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PathSandboxError } from "./pathSandbox.js";
import { createReadFileTool, createWriteFileTool } from "./fsTools.js";
import { callTool } from "./testHelpers.js";

describe("createReadFileTool", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-readtool-"));
    writeFileSync(join(root, "Example.php"), "<?php // hi\n", "utf8");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("reads a file inside root", async () => {
    const readFile = createReadFileTool(root);
    const result = await callTool(readFile, { path: "Example.php" });
    expect(result.content).toContain("<?php");
  });

  it("refuses a path that escapes root", async () => {
    const readFile = createReadFileTool(root);
    await expect(callTool(readFile, { path: "../../etc/passwd" })).rejects.toThrow(PathSandboxError);
  });

  it("refuses a directory, not just a missing file", async () => {
    mkdirSync(join(root, "sub"));
    const readFile = createReadFileTool(root);
    await expect(callTool(readFile, { path: "sub" })).rejects.toThrow(/not a regular file/);
  });

  it("truncates a very large file instead of returning it whole", async () => {
    writeFileSync(join(root, "big.txt"), "y".repeat(30_000), "utf8");
    const readFile = createReadFileTool(root);
    const result = await callTool(readFile, { path: "big.txt" });
    expect(result.content.length).toBeLessThan(21_000);
    expect(result.content).toContain("truncated");
  });

  it("is declared read-only", () => {
    const readFile = createReadFileTool(root);
    expect(readFile.annotations?.readOnly).toBe(true);
  });
});

describe("createWriteFileTool", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-writetool-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("writes a file inside root, creating parent directories", async () => {
    const writeFile = createWriteFileTool(root);
    const result = await callTool(writeFile, { path: "app/Foo.php", content: "<?php // fixed\n" });
    expect(result.bytesWritten).toBeGreaterThan(0);
    expect(readFileSync(join(root, "app/Foo.php"), "utf8")).toBe("<?php // fixed\n");
  });

  it("refuses to write under .git", async () => {
    const writeFile = createWriteFileTool(root);
    await expect(callTool(writeFile, { path: ".git/config", content: "x" })).rejects.toThrow(PathSandboxError);
  });

  it("refuses to write .env.testing", async () => {
    const writeFile = createWriteFileTool(root);
    await expect(callTool(writeFile, { path: ".env.testing", content: "x" })).rejects.toThrow(PathSandboxError);
  });

  it("refuses an escape outside root", async () => {
    const writeFile = createWriteFileTool(root);
    await expect(callTool(writeFile, { path: "../../outside.php", content: "x" })).rejects.toThrow(PathSandboxError);
  });
});
