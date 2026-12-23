import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ev, writeRunFixture } from "../testing/reportFixtures.js";
import { runEndReportLines } from "./nightshift.js";
import { main, parseReportArgs, type ReportDeps } from "./report.js";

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

async function run(
  argv: readonly string[],
  open?: ReportDeps["open"],
  extra: Partial<ReportDeps> = {},
  env: NodeJS.ProcessEnv = {}
): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const deps: ReportDeps = { fetch: async () => ({ ok: true, status: 204 }), log: (line) => lines.push(...line.split("\n")), isTTY: false, ...(open ? { open } : {}), ...extra };
  const code = await main([...argv, "--runs-root", runsRoot], env, deps);
  return { code, lines };
}

function htmlOf(runId: string): string {
  return join(runsRoot, runId, "report", "index.html");
}

describe("nightshift:report", () => {
  it("defaults to the newest run and prints the absolute path alone on a line, then the encoded file:// URL last", async () => {
    const { code, lines } = await run([]);
    const html = htmlOf("run-new");
    expect(code).toBe(0);
    expect(existsSync(html)).toBe(true);
    expect(existsSync(join(runsRoot, "run-old", "report"))).toBe(false);
    expect(lines.slice(-4)).toEqual(["Report file:", html, "Report ready:", `  ${pathToFileURL(html).href}`]);
    expect(html).toContain("ns-report cli "); // the temp folder's name has spaces...
    expect(lines.at(-1)).toContain("ns-report%20cli%20"); // ...encoded as %20 in the link
    expect(lines.at(-1)).not.toContain(" cli ");
  });

  it("prints no escape sequence when stdout is not a TTY or NO_COLOR is set, and an OSC 8 link in a supporting TTY", async () => {
    const plain = await run([], undefined, { isTTY: false }, { TERM_PROGRAM: "iTerm.app" });
    expect(plain.lines.join("\n")).not.toContain("\u001b");
    const noColor = await run([], undefined, { isTTY: true }, { TERM_PROGRAM: "iTerm.app", NO_COLOR: "1" });
    expect(noColor.lines.join("\n")).not.toContain("\u001b");
    const linked = await run([], undefined, { isTTY: true }, { TERM_PROGRAM: "iTerm.app" });
    const url = pathToFileURL(htmlOf("run-new")).href;
    expect(linked.lines.slice(-2)).toEqual([`  \u001b]8;;${url}\u001b\\Open the morning report\u001b]8;;\u001b\\`, `  ${url}`]);
  });

  it("--serve serves the report on 127.0.0.1, prints the http URL on its own line, opens it in the browser by itself, and stops cleanly", async () => {
    const opened: string[] = [];
    let stop: () => void = () => undefined;
    let fetched: { status: number; body: string } | null = null;
    const { code, lines } = await run(["run-old", "--serve", "--port", "0"], async (url) => {
      opened.push(url);
      return { ok: false, message: "could not run open (ENOENT)" };
    }, {
      waitForStop: () => new Promise<void>((resolve) => (stop = resolve)),
      onServing: (url) => {
        fetch(url)
          .then(async (res) => {
            fetched = { status: res.status, body: await res.text() };
          })
          .finally(() => stop());
      },
    });
    expect(code).toBe(0);
    const served = lines.find((line) => line.startsWith("Report: "));
    expect(served).toMatch(/^Report: http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(lines).toContain(htmlOf("run-old"));
    expect(opened).toEqual([served!.slice("Report: ".length)]);
    expect(lines).toContain(`Could not open a browser (could not run open (ENOENT)); open the link instead: ${opened[0]}`);
    expect(fetched).toMatchObject({ status: 200 });
    expect(fetched!.body).toContain("<!doctype html>");
    expect(lines.at(-1)).toBe("Server stopped.");
  });

  it("exits 0 on SIGINT when serving (a real child process), with no escape sequences on a non-TTY stdout", async () => {
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const script = join(dirname(fileURLToPath(import.meta.url)), "report.ts");
    const child = spawn(process.execPath, ["--import", tsx, script, "run-new", "--serve", "--no-open", "--port", "0", "--runs-root", runsRoot], {
      cwd: root,
      env: { ...process.env, TERM_PROGRAM: "iTerm.app" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    const url = await new Promise<string>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        const match = /^Report: (http:\/\/127\.0\.0\.1:\d+\/)$/m.exec(out);
        if (match) resolve(match[1]!);
      });
      child.once("exit", () => reject(new Error(`exited before serving: ${out}`)));
    });
    expect((await fetch(url)).status).toBe(200);
    child.kill("SIGINT");
    expect(await exited).toEqual({ code: 0, signal: null });
    expect(out).not.toContain("\u001b");
    expect(out).toContain("Server stopped.");
  }, 30_000);

  it("refuses a bad --port, and --port without --serve", () => {
    expect(parseReportArgs(["--serve", "--port", "99999"])).toBe("--port needs a number from 0 to 65535.");
    expect(parseReportArgs(["--serve", "--port", "abc"])).toBe("--port needs a number from 0 to 65535.");
    expect(parseReportArgs(["--port", "4173"])).toBe("--port only applies with --serve.");
    expect(parseReportArgs(["r", "--serve"])).toMatchObject({ runId: "r", serve: true, port: null });
  });

  it("--serve opens the browser unless --no-open; without --serve only --open does", () => {
    expect(parseReportArgs(["--serve"])).toMatchObject({ serve: true, open: true });
    expect(parseReportArgs(["--serve", "--no-open"])).toMatchObject({ serve: true, open: false });
    expect(parseReportArgs(["--no-open", "--serve"])).toMatchObject({ serve: true, open: false });
    expect(parseReportArgs([])).toMatchObject({ serve: false, open: false });
    expect(parseReportArgs(["--open"])).toMatchObject({ serve: false, open: true });
  });

  it("--serve --no-open never calls the browser opener", async () => {
    const opened: string[] = [];
    const { code } = await run(["run-old", "--serve", "--no-open", "--port", "0"], async (url) => {
      opened.push(url);
      return { ok: true, message: "Opened with open." };
    }, { waitForStop: () => Promise.resolve() });
    expect(code).toBe(0);
    expect(opened).toEqual([]);
  });

  it("npm run nightshift:serve [-- run-id] serves and opens the report, on a random port", () => {
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts["nightshift:serve"]).toBe("tsx src/cli/report.ts --serve");
    // npm appends the run id after the script's own flags.
    expect(parseReportArgs(["--serve", "run-1"])).toMatchObject({ runId: "run-1", serve: true, open: true, port: null });
  });

  it("at the end of a run, the supervisor prints only the file:// URL and the command that serves it", () => {
    expect(runEndReportLines("run-1", { ok: true, url: "file:///a%20b/runs/run-1/report/index.html", data: {} as never })).toEqual([
      "Report ready:",
      "  file:///a%20b/runs/run-1/report/index.html",
      "To open it in your browser from any terminal:",
      "  npm run nightshift:serve -- run-1",
    ]);
    expect(runEndReportLines("run-1", { ok: false, reason: "disk full" })[0]).toContain("report_failed");
  });

  it("--open that fails or throws is not fatal: the command still succeeds and prints the URL", async () => {
    const failing = await run(["run-old", "--open"], async () => ({ ok: false, message: "could not run xdg-open (ENOENT)" }));
    expect(failing.code).toBe(0);
    expect(failing.lines).toContain(`Could not open a browser (could not run xdg-open (ENOENT)); open the link instead: ${pathToFileURL(htmlOf("run-old")).href}`);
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
