import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { openerFor, openInBrowser, type OpenerChild, type SpawnLike } from "./openReport.js";

const URL_ = "file:///reports/run%201/report/index.html";

function fakeChild(behave: (child: EventEmitter) => void): { spawn: SpawnLike; calls: { command: string; args: readonly string[] }[] } {
  const calls: { command: string; args: readonly string[] }[] = [];
  const spawn: SpawnLike = (command, args) => {
    calls.push({ command, args });
    const child = Object.assign(new EventEmitter(), { unref: () => undefined });
    setImmediate(() => behave(child));
    return child as unknown as OpenerChild;
  };
  return { spawn, calls };
}

describe("openerFor", () => {
  it("uses each system's own opener", () => {
    expect(openerFor("darwin", URL_)).toEqual({ command: "open", args: [URL_] });
    expect(openerFor("linux", URL_)).toEqual({ command: "xdg-open", args: [URL_] });
    expect(openerFor("win32", URL_)).toEqual({ command: "cmd", args: ["/c", "start", "", URL_] });
  });
});

describe("openInBrowser", () => {
  it("reports success when the opener exits 0", async () => {
    const { spawn, calls } = fakeChild((child) => child.emit("exit", 0));
    expect(await openInBrowser(URL_, { platform: "darwin", spawn })).toEqual({ ok: true, message: "Opened with open." });
    expect(calls).toEqual([{ command: "open", args: [URL_] }]);
  });

  it("never throws: a missing opener, a non-zero exit or a spawn that throws all come back as ok=false", async () => {
    const missing = fakeChild((child) => child.emit("error", Object.assign(new Error("spawn xdg-open ENOENT"), { code: "ENOENT" })));
    expect(await openInBrowser(URL_, { platform: "linux", spawn: missing.spawn })).toEqual({ ok: false, message: "could not run xdg-open (ENOENT)" });

    const nonZero = fakeChild((child) => child.emit("exit", 4));
    expect(await openInBrowser(URL_, { platform: "linux", spawn: nonZero.spawn })).toEqual({ ok: false, message: "xdg-open exited with code 4" });

    const throwing: SpawnLike = () => {
      throw new Error("not allowed");
    };
    expect(await openInBrowser(URL_, { platform: "darwin", spawn: throwing })).toEqual({ ok: false, message: "could not run open (not allowed)" });
  });

  it("takes a silent opener as launched after the wait", async () => {
    const silent = fakeChild(() => undefined);
    expect(await openInBrowser(URL_, { platform: "darwin", spawn: silent.spawn, waitMs: 10 })).toMatchObject({ ok: true });
  });
});
