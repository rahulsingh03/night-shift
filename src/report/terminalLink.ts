/** Clickable links in the terminal: always the plain URL, plus an OSC 8 hyperlink where the terminal supports it. */

export const LINK_TEXT = "Open the morning report";

/** Terminals known to render OSC 8 hyperlinks, by TERM_PROGRAM (or their own env variables). */
const OSC8_TERM_PROGRAMS: ReadonlySet<string> = new Set(["iTerm.app", "vscode", "ghostty", "WezTerm"]);

export function supportsOsc8(env: NodeJS.ProcessEnv): boolean {
  if (env.TERM_PROGRAM && OSC8_TERM_PROGRAMS.has(env.TERM_PROGRAM)) return true;
  if (env.TERM === "xterm-kitty" || env.KITTY_WINDOW_ID) return true;
  if (env.TERM === "xterm-ghostty" || env.GHOSTTY_RESOURCES_DIR) return true;
  return Boolean(env.WEZTERM_EXECUTABLE);
}

/** NO_COLOR (https://no-color.org): set to any non-empty value, no escape sequences at all. */
export function escapesAllowed(isTTY: boolean, env: NodeJS.ProcessEnv): boolean {
  return isTTY && !env.NO_COLOR;
}

/** The link lines to print: an OSC 8 hyperlink line when allowed and supported, then always the plain URL. */
export function linkLines(url: string, isTTY: boolean, env: NodeJS.ProcessEnv, indent = "  "): string[] {
  // Our URLs are percent-encoded already; this only guarantees no control character can end the sequence early.
  // eslint-disable-next-line no-control-regex
  const safe = url.replace(/[\u0000-\u001f\u007f]/g, "");
  const lines: string[] = [];
  if (escapesAllowed(isTTY, env) && supportsOsc8(env)) lines.push(`${indent}\u001b]8;;${safe}\u001b\\${LINK_TEXT}\u001b]8;;\u001b\\`);
  lines.push(`${indent}${safe}`);
  return lines;
}
