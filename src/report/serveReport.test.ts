import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  candidatePorts,
  listenWithFallback,
  RANDOM_PORT_MAX,
  RANDOM_PORT_MIN,
  RANDOM_PORT_TRIES,
  randomPorts,
  resolveRequest,
  serveReport,
  SERVE_HOST,
  type RunningServer,
} from "./serveReport.js";

let root: string;
let reportDir: string;
let running: RunningServer | null = null;
const blockers: Server[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ns-serve-")));
  const runDir = join(root, "runs", "run-1");
  reportDir = join(runDir, "report");
  mkdirSync(join(reportDir, "img"), { recursive: true });
  writeFileSync(join(reportDir, "index.html"), "<!doctype html><title>report</title>", "utf8");
  writeFileSync(join(reportDir, "img", "card.png"), "png", "utf8");
  writeFileSync(join(reportDir, ".secret.html"), "dotfile", "utf8");
  writeFileSync(join(reportDir, "notes.txt"), "not on the allowlist", "utf8");
  writeFileSync(join(runDir, "secret.html"), "OUTSIDE THE REPORT FOLDER", "utf8");
  writeFileSync(join(runDir, "events.jsonl"), "{}", "utf8");
  symlinkSync(join(runDir, "secret.html"), join(reportDir, "leak.html"));
  symlinkSync(runDir, join(reportDir, "up"));
  symlinkSync(join(reportDir, "index.html"), join(reportDir, "alias.html"));
});

afterEach(async () => {
  await running?.close();
  running = null;
  for (const blocker of blockers.splice(0)) await new Promise<void>((resolve) => blocker.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

interface RawResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/** A request with the path sent exactly as given (fetch would normalize `..` away). */
function raw(port: number, path: string, method = "GET"): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request({ host: SERVE_HOST, port, path, method }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("the report server", () => {
  it("binds to 127.0.0.1 only and serves the report with no-store and nosniff", async () => {
    running = await serveReport(reportDir, 0);
    expect((running.server.address() as AddressInfo).address).toBe("127.0.0.1");
    expect(running.url).toBe(`http://127.0.0.1:${running.port}/`);
    for (const path of ["/", "/index.html", "/alias.html"]) {
      const res = await raw(running.port, path);
      expect(res.status).toBe(200);
      expect(res.body).toContain("<title>report</title>");
      expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
    }
    expect((await raw(running.port, "/img/card.png")).headers["content-type"]).toBe("image/png");
  });

  it.each([
    ["../secret.html", "/../secret.html"],
    ["nested ..", "/img/../../secret.html"],
    ["%2e%2e", "/%2e%2e/secret.html"],
    ["%2E%2E mixed case", "/%2E%2e/events.jsonl"],
    ["encoded slash", "/..%2fsecret.html"],
    ["symlinked file out of the folder", "/leak.html"],
    ["symlinked folder out of the folder", "/up/secret.html"],
    ["dotfile", "/.secret.html"],
    ["encoded dotfile", "/%2esecret.html"],
    ["type outside the allowlist", "/notes.txt"],
  ])("refuses %s with 403", async (_name, path) => {
    running = await serveReport(reportDir, 0);
    const res = await raw(running.port, path);
    expect(res.status).toBe(403);
    expect(res.body).not.toContain("OUTSIDE");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("refuses absolute paths, absolute-form targets, backslashes and bad encoding without leaving the folder", async () => {
    running = await serveReport(reportDir, 0);
    const outside = join(root, "runs", "run-1", "secret.html");
    expect((await raw(running.port, outside)).status).toBe(404); // read as a path inside the report folder
    expect((await raw(running.port, "/etc/passwd")).status).toBe(404);
    expect((await raw(running.port, "//etc/passwd")).status).toBe(400);
    expect((await raw(running.port, `http://127.0.0.1:${running.port}/index.html`)).status).toBe(400);
    expect((await raw(running.port, "/..\\secret.html")).status).toBe(400);
    expect((await raw(running.port, "/%E0%A4%A")).status).toBe(400);
    expect((await raw(running.port, "/%00index.html")).status).toBe(400);
  });

  it.each(["POST", "PUT", "DELETE", "HEAD", "OPTIONS"])("answers %s with 405 and Allow: GET", async (method) => {
    running = await serveReport(reportDir, 0);
    const res = await raw(running.port, "/index.html", method);
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe("GET");
  });
});

describe("resolveRequest", () => {
  it("maps plain paths inside the folder only", () => {
    const real = realpathSync(reportDir);
    expect(resolveRequest(real, "/img/card.png?x=1#y")).toMatchObject({ ok: true, path: join(real, "img", "card.png"), type: "image/png" });
    expect(resolveRequest(real, "/img")).toMatchObject({ ok: false, status: 404 }); // no index.html in img/
    expect(resolveRequest(real, "index.html")).toMatchObject({ ok: false, status: 400 });
  });
});

describe("port selection", () => {
  it("tries the asked-for port, the next ten, then one the OS assigns", () => {
    expect(candidatePorts(4173)).toEqual([4173, 4174, 4175, 4176, 4177, 4178, 4179, 4180, 4181, 4182, 4183, 0]);
    expect(candidatePorts(65534)).toEqual([65534, 65535, 0]);
    expect(candidatePorts(0)).toEqual([0]);
  });

  it("with no port asked for, tries up to 20 different random ports in 10000-15000, then one the OS assigns", () => {
    const ports = candidatePorts(null);
    expect(ports.at(-1)).toBe(0);
    const random = ports.slice(0, -1);
    expect(random).toHaveLength(RANDOM_PORT_TRIES);
    expect(new Set(random).size).toBe(RANDOM_PORT_TRIES);
    for (const port of random) {
      expect(port).toBeGreaterThanOrEqual(RANDOM_PORT_MIN);
      expect(port).toBeLessThanOrEqual(RANDOM_PORT_MAX);
    }
    expect(randomPorts(() => 0)).toEqual([RANDOM_PORT_MIN]); // a stuck random source gives fewer ports, never a hang
    expect(randomPorts(() => 0.999999999)).toEqual([RANDOM_PORT_MAX]);
  });

  it("serves on a random port in 10000-15000 by default, skipping one that is busy", async () => {
    const blocker = createServer();
    blockers.push(blocker);
    let busy = RANDOM_PORT_MIN;
    for (; busy < RANDOM_PORT_MAX; busy += 1) {
      const bound = await new Promise<boolean>((resolve) => {
        blocker.once("error", () => resolve(false));
        blocker.listen(busy, SERVE_HOST, () => resolve(true));
      });
      if (bound) break;
    }
    const span = RANDOM_PORT_MAX - RANDOM_PORT_MIN + 1;
    const toRandom = (port: number): number => (port - RANDOM_PORT_MIN + 0.5) / span;
    // The busy port is drawn first, then the ports after it (wrapping inside the range).
    const sequence = [busy, ...Array.from({ length: 40 }, (_, i) => RANDOM_PORT_MIN + ((busy - RANDOM_PORT_MIN + 1 + i) % span))];
    running = await serveReport(reportDir, null, () => toRandom(sequence.shift() ?? RANDOM_PORT_MIN));
    expect(running.port).not.toBe(busy);
    expect(running.port).toBeGreaterThanOrEqual(RANDOM_PORT_MIN);
    expect(running.port).toBeLessThanOrEqual(RANDOM_PORT_MAX);
    expect((running.server.address() as AddressInfo).address).toBe("127.0.0.1");
    expect((await raw(running.port, "/")).status).toBe(200);
  });

  it("moves on when the port is busy, and still binds to 127.0.0.1", async () => {
    const blocker = createServer();
    blockers.push(blocker);
    await new Promise<void>((resolve) => blocker.listen(0, SERVE_HOST, resolve));
    const busy = (blocker.address() as AddressInfo).port;
    const server = createServer();
    blockers.push(server);
    const port = await listenWithFallback(server, busy);
    expect(port).not.toBe(busy);
    expect(port).toBeGreaterThan(0);
    expect((server.address() as AddressInfo).address).toBe("127.0.0.1");
  });
});
