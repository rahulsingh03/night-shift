import { createConnection } from "node:net";

const TIMEOUT_MS = 5_000;

/** Sends PING and resolves with the raw reply ("+PONG", or an error reply from a server that is up); rejects when Redis cannot be reached. */
export function redisPing(host: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port });
    let reply = "";
    socket.setTimeout(TIMEOUT_MS, () => {
      socket.destroy();
      reject(new Error(`timed out connecting to ${host}:${port}`));
    });
    socket.on("connect", () => socket.write("PING\r\n"));
    socket.on("data", (chunk) => {
      reply += chunk.toString("utf8");
      if (reply.includes("\r\n")) {
        socket.end();
        resolve(reply.trim());
      }
    });
    socket.on("error", reject);
    // No effect once settled; without it a server that hangs up without replying would never settle.
    socket.on("close", () => reject(new Error(`${host}:${port} closed the connection without a reply`)));
  });
}
