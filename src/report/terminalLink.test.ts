import { describe, expect, it } from "vitest";
import { linkLines, supportsOsc8 } from "./terminalLink.js";

const URL_ = "file:///Users/you/my%20runs/run-1/report/index.html";
const OSC8 = "\u001b]8;;";

describe("supportsOsc8", () => {
  it("recognises iTerm, VS Code, Ghostty, WezTerm and kitty, and nothing else", () => {
    for (const env of [{ TERM_PROGRAM: "iTerm.app" }, { TERM_PROGRAM: "vscode" }, { TERM_PROGRAM: "ghostty" }, { TERM_PROGRAM: "WezTerm" }, { TERM: "xterm-kitty" }, { KITTY_WINDOW_ID: "1" }]) {
      expect(supportsOsc8(env)).toBe(true);
    }
    expect(supportsOsc8({ TERM_PROGRAM: "Apple_Terminal" })).toBe(false);
    expect(supportsOsc8({})).toBe(false);
  });
});

describe("linkLines", () => {
  it("adds an OSC 8 hyperlink before the plain URL in a supporting terminal", () => {
    expect(linkLines(URL_, true, { TERM_PROGRAM: "iTerm.app" })).toEqual([`  ${OSC8}${URL_}\u001b\\Open the morning report${OSC8}\u001b\\`, `  ${URL_}`]);
  });

  it("prints only the plain URL, with no escape sequence, when not a TTY, with NO_COLOR, or in other terminals", () => {
    for (const [isTTY, env] of [
      [false, { TERM_PROGRAM: "iTerm.app" }],
      [true, { TERM_PROGRAM: "iTerm.app", NO_COLOR: "1" }],
      [true, { TERM_PROGRAM: "Apple_Terminal" }],
    ] as const) {
      const lines = linkLines(URL_, isTTY, env);
      expect(lines).toEqual([`  ${URL_}`]);
      expect(lines.join("")).not.toContain("\u001b");
    }
  });

  it("strips control characters, so a URL cannot end the hyperlink early", () => {
    expect(linkLines("http://127.0.0.1:4173/\u001b]8;;x\u0007", false, {})).toEqual(["  http://127.0.0.1:4173/]8;;x"]);
  });
});
