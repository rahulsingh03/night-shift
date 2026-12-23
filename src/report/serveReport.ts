import { createReadStream, realpathSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, sep } from "node:path";

/**
 * A static server for ONE run's report folder (runs/<id>/report/), for terminals that cannot open a
 * file:// link. Bound to 127.0.0.1 only. Started only by `nightshift:report --serve`, never by the
 * supervisor or an unattended run.
 */

export const SERVE_HOST = "127.0.0.1";
/** With no --port: a random port in this range (inclusive), so it rarely clashes with dev servers. */
export const RANDOM_PORT_MIN = 10000;
export const RANDOM_PORT_MAX = 15000;
/** With no --port: how many different random ports to try before one the OS assigns. */
export const RANDOM_PORT_TRIES = 20;
/** After an asked-for port: this many more, then one the OS assigns. */
export const PORT_FALLBACKS = 10;

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

const BASE_HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } as const;

function reply(res: ServerResponse, status: number, text: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, { ...BASE_HEADERS, "Content-Type": "text/plain; charset=utf-8", ...extra });
  res.end(`${text}\n`);
}

function isInside(root: string, path: string): boolean {
  return path === root || path.startsWith(root + sep);
}

export type Resolved = { readonly ok: true; readonly path: string; readonly type: string } | { readonly ok: false; readonly status: 400 | 403 | 404; readonly text: string };

/**
 * Maps a request target to a file inside `realRoot` (already realpath'd), or says why not. Rejects
 * anything that is not a plain origin-form path, `..` (raw or percent-encoded), backslashes and NUL,
 * dotfiles, symlinks that lead out of the folder, and file types outside the allowlist.
 */
export function resolveRequest(realRoot: string, target: string): Resolved {
  if (!target.startsWith("/") || target.startsWith("//")) return { ok: false, status: 400, text: "Bad request" };
  const rawPath = target.split(/[?#]/, 1)[0] ?? "/";
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { ok: false, status: 400, text: "Bad request" };
  }
  if (decoded.includes("\\") || decoded.includes("\0")) return { ok: false, status: 400, text: "Bad request" };
  const segments = decoded.split("/").filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === ".." || segment === ".")) return { ok: false, status: 403, text: "Forbidden" };
  if (segments.some((segment) => segment.startsWith("."))) return { ok: false, status: 403, text: "Forbidden" };
  if (decoded.endsWith("/")) segments.push("index.html");

  const candidate = join(realRoot, ...segments);
  if (!isInside(realRoot, candidate)) return { ok: false, status: 403, text: "Forbidden" };
  let real: string;
  try {
    real = realpathSync(candidate);
  } catch {
    return { ok: false, status: 404, text: "Not found" };
  }
  if (!isInside(realRoot, real)) return { ok: false, status: 403, text: "Forbidden" };
  if (statSync(real).isDirectory()) {
    // A folder serves its own index.html, under the same checks (it could be a symlink out).
    if (decoded.endsWith("/")) return { ok: false, status: 404, text: "Not found" };
    return resolveRequest(realRoot, `${rawPath}/`);
  }
  const type = CONTENT_TYPES[extname(real).toLowerCase()];
  if (!type) return { ok: false, status: 403, text: "Forbidden" };
  return { ok: true, path: real, type };
}

export function createReportServer(reportDir: string): Server {
  const realRoot = realpathSync(reportDir);
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "GET") {
      reply(res, 405, "Method not allowed", { Allow: "GET" });
      return;
    }
    const resolved = resolveRequest(realRoot, req.url ?? "/");
    if (!resolved.ok) {
      reply(res, resolved.status, resolved.text);
      return;
    }
    res.writeHead(200, { ...BASE_HEADERS, "Content-Type": resolved.type });
    createReadStream(resolved.path)
      .on("error", () => res.destroy())
      .pipe(res);
  });
}

/** Up to RANDOM_PORT_TRIES different ports from RANDOM_PORT_MIN..RANDOM_PORT_MAX, in random order. */
export function randomPorts(random: () => number = Math.random): number[] {
  const span = RANDOM_PORT_MAX - RANDOM_PORT_MIN + 1;
  const picked = new Set<number>();
  // Bounded, so a poor random source can only give fewer ports, never loop forever.
  for (let draw = 0; draw < RANDOM_PORT_TRIES * 10 && picked.size < RANDOM_PORT_TRIES; draw += 1) {
    picked.add(RANDOM_PORT_MIN + Math.min(span - 1, Math.floor(random() * span)));
  }
  return [...picked];
}

/**
 * The ports to try in order, ending with 0 (the OS picks). No port asked for (null): random ports in
 * 10000-15000. A port asked for: it, then the next ten. Port 0 alone when 0 was asked for.
 */
export function candidatePorts(port: number | null, random: () => number = Math.random): number[] {
  if (port === null) return [...randomPorts(random), 0];
  if (port === 0) return [0];
  const ports: number[] = [];
  for (let p = port; p <= Math.min(65535, port + PORT_FALLBACKS); p += 1) ports.push(p);
  return [...ports, 0];
}

function listenOnce(server: Server, port: number): Promise<"ok" | NodeJS.ErrnoException> {
  return new Promise((resolve) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off("listening", onListening);
      resolve(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve("ok");
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, SERVE_HOST);
  });
}

/**
 * Listens on 127.0.0.1 only, moving to the next candidate port while one is busy. Returns the port in use.
 * Trying to listen is the availability check: a separate "is it free?" probe could lose a race.
 */
export async function listenWithFallback(server: Server, port: number | null, random: () => number = Math.random): Promise<number> {
  let lastError: NodeJS.ErrnoException | null = null;
  for (const candidate of candidatePorts(port, random)) {
    const result = await listenOnce(server, candidate);
    if (result === "ok") return (server.address() as AddressInfo).port;
    lastError = result;
    if (result.code !== "EADDRINUSE" && result.code !== "EACCES") break;
  }
  throw new Error(`could not listen on ${SERVE_HOST} (${lastError?.code ?? "unknown error"})`);
}

export interface RunningServer {
  readonly server: Server;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

/** port null: a random free port in 10000-15000. */
export async function serveReport(reportDir: string, port: number | null = null, random: () => number = Math.random): Promise<RunningServer> {
  const server = createReportServer(reportDir);
  const actual = await listenWithFallback(server, port, random);
  return {
    server,
    port: actual,
    url: `http://${SERVE_HOST}:${actual}/`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Resolves on the first SIGINT or SIGTERM; the listeners keep Node from exiting with a signal status. */
export function waitForStopSignal(): Promise<NodeJS.Signals> {
  return new Promise((resolve) => {
    const stop = (signal: NodeJS.Signals): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve(signal);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
}
