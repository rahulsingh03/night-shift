import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ev, writeRunFixture } from "../testing/reportFixtures.js";
import { main, type ReportDeps } from "./report.js";

let root: string;
let runsRoot: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ns-report cli "));
  runsRoot = join(root, "runs");
  for (const [runId, startedAt] of [
    ["run-old", "2026-12-21T10:00:00.000Z"],
    ["run-new", "2026-12-22T10:00:00.000Z"],
  ] as const) {
    writeRunFixture(runsRoot, { runId, run: { startedAt }, events: [ev(0, "run_started", `runId=${runId}`), ev(60, "run_stopped", "deadline_reached")] });
  }
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function run(argv: readonly string[], open?: ReportDeps["open"]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const deps: ReportDeps = { fetch: async () => ({ ok: true, status: 204 }), log: (line) => lines.push(...line.split("\n")), ...(open ? { open } : {}) };
  const code = await main([...argv, "--runs-root", runsRoot], {}, deps);
  return { code, lines };
}

describe("nightshift:report", () => {
  it("defaults to the newest run and prints the plain path, then the clickable file:// URL last", async () => {
    const { code, lines } = await run([]);
    const html = join(runsRoot, "run-new", "report", "index.html");
    expect(code).toBe(0);
    expect(existsSync(html)).toBe(true);
    expect(existsSync(join(runsRoot, "run-old", "report"))).toBe(false);
    expect(lines.slice(-3)).toEqual([`Report file: ${html}`, "Report ready:", `  ${pathToFileURL(html).href}`]);
    expect(lines.at(-1)).toContain("%20"); // the temp folder's name has spaces
  });

  it("--open that fails or throws is not fatal: the command still succeeds and prints the URL", async () => {
    const failing = await run(["run-old", "--open"], async () => ({ ok: false, message: "could not run xdg-open (ENOENT)" }));
    expect(failing.code).toBe(0);
    expect(failing.lines).toContain("--open: could not open a browser (could not run xdg-open (ENOENT)); open the link below instead.");
    expect(failing.lines.at(-2)).toBe("Report ready:");

    const throwing = await run(["run-old", "--open"], () => Promise.reject(new Error("no display")));
    expect(throwing.code).toBe(0);
    expect(throwing.lines.at(-2)).toBe("Report ready:");
    expect(throwing.lines.at(-1)).toBe(`  ${pathToFileURL(join(runsRoot, "run-old", "report", "index.html")).href}`);
  });

  it("opens the report's URL with --open, and only then", async () => {
    const opened: string[] = [];
    const open: ReportDeps["open"] = async (url) => {
      opened.push(url);
      return { ok: true, message: "Opened with open." };
    };
    await run(["run-new"], open);
    expect(opened).toEqual([]);
    await run(["run-new", "--open"], open);
    expect(opened).toEqual([pathToFileURL(join(runsRoot, "run-new", "report", "index.html")).href]);
  });

  it("says so when there is no run to report on", async () => {
    rmSync(runsRoot, { recursive: true, force: true });
    const { code, lines } = await run([]);
    expect(code).toBe(1);
    expect(lines[0]).toContain("No runs found");
  });
});
