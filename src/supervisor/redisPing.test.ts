import { createServer, type AddressInfo, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { redisPing } from "./redisPing.js";

describe("redisPing", () => {
  let server: Server | null = null;

  afterEach(() => {
    server?.close();
    server = null;
  });

  function listen(reply: string | null): Promise<number> {
    const created = createServer((socket) => {
      if (reply === null) socket.destroy();
      else socket.on("data", () => socket.write(reply));
    });
    server = created;
    return new Promise((resolve) => created.listen(0, "127.0.0.1", () => resolve((created.address() as AddressInfo).port)));
  }

  it("resolves with the server's reply", async () => {
    await expect(redisPing("127.0.0.1", await listen("+PONG\r\n"))).resolves.toBe("+PONG");
  });

  it("rejects, rather than hanging, when the server hangs up or nothing listens", async () => {
    const port = await listen(null);
    await expect(redisPing("127.0.0.1", port)).rejects.toThrow();
    await new Promise((resolve) => server!.close(resolve));
    await expect(redisPing("127.0.0.1", port)).rejects.toThrow();
  });
});
