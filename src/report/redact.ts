import { homedir } from "node:os";
import { basename } from "node:path";

export const REDACTED = "[redacted]";

/** Env names whose values are secrets: passwords, keys, tokens, webhook URLs. */
const SECRET_ENV_NAME = /PASSWORD|SECRET|TOKEN|API_?KEY|WEBHOOK/i;

/**
 * Text patterns that are secrets whatever the env says. The assignment pattern needs the secret word
 * right before `=`/`:`, so `DB_PASSWORD=x` and `dbPassword=x` match but `maxOutputTokens=16384` does not.
 */
const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/https?:\/\/(?:[\w-]+\.)*(?:discord(?:app)?\.com\/api\/webhooks|hooks\.slack\.com)\/[^\s"'<>)]+/gi, "[redacted webhook]"],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/-]{12,}=*/g, `$1 ${REDACTED}`],
  [/\b(\w*(?:password|passwd|pwd|secret|token|api[_-]?key))(\s{0,3}[=:]\s{0,3})("?)(?!\[redacted)[^\s,;"'\]]{1,200}/gi, `$1$2$3${REDACTED}`],
];

export interface RedactorInput {
  /** Env whose secret-looking values are removed wherever they appear. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Repo roots shown relative: `<root>/a/b` becomes `a/b`, the bare root becomes its folder name. */
  readonly repoRoots: readonly string[];
  /** Defaults to the OS home directory; anything left under it is shown as `~/...`. */
  readonly home?: string;
  /** More literal strings to remove (e.g. the user and host names); ignored when shorter than 4 characters. */
  readonly extraSecrets?: readonly string[];
  /**
   * For text that leaves the machine (chat messages): also removes every absolute or home path, IP
   * addresses, connection strings and `Host:`/`Database:`-style DB details.
   */
  readonly publicMode?: boolean;
}

/** Applied after the patterns above, in public mode only. */
const PUBLIC_PATTERNS: readonly [RegExp, string][] = [
  [/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/@]{1,200}@[^\s/]{1,200}/gi, "[redacted connection]"],
  [/(?<![\w.~:/-])\/(?:Users|home|root|private|var|tmp|opt|mnt|Volumes|srv|etc)(?:\/[^\s"'`<>()|,;]{0,300})?/g, "[path]"],
  [/(?<![\w.])~\/[^\s"'`<>()|,;]{0,300}/g, "[path]"],
  [/\b[A-Za-z]:\\[^\s"'`<>|]{0,300}/g, "[path]"],
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "[host]"],
  [/\b(Host|Database|Username|User)(:\s{0,2})[^\s,)]{1,200}/g, `$1$2${REDACTED}`],
];

export type Redactor = (text: string) => string;

function trimTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 1 && path[end - 1] === "/") end -= 1;
  return path.slice(0, end);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Builds the one function every string in the report passes through before it is written anywhere. */
export function makeRedactor(input: RedactorInput): Redactor {
  const secrets = Object.entries(input.env)
    .filter(([name, value]) => SECRET_ENV_NAME.test(name) && typeof value === "string" && value.length >= 4)
    .map(([, value]) => value as string)
    .concat((input.extraSecrets ?? []).filter((value) => value.length >= 4))
    .sort((a, b) => b.length - a.length);
  const publicPatterns = input.publicMode ? PUBLIC_PATTERNS : [];
  const roots = [...new Set(input.repoRoots.filter((root) => root.length > 1).map(trimTrailingSlashes))].sort((a, b) => b.length - a.length);
  const home = trimTrailingSlashes(input.home ?? homedir());
  const rootPatterns = roots.map((root) => [new RegExp(`${escapeRegExp(root)}(?![\\w.-])(/)?`, "g"), basename(root)] as const);
  const homePattern = home.length > 1 ? new RegExp(`${escapeRegExp(home)}(?![\\w.-])`, "g") : null;

  return (text) => {
    let out = text;
    for (const secret of secrets) out = out.split(secret).join(REDACTED);
    for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
    for (const [pattern, name] of rootPatterns) out = out.replace(pattern, (_match, slash: string | undefined) => (slash ? "" : name));
    if (homePattern) out = out.replace(homePattern, "~");
    for (const [pattern, replacement] of publicPatterns) out = out.replace(pattern, replacement);
    return out;
  };
}

/** Applies `redact` to every string inside a JSON-like value (objects, arrays), returning a copy. */
export function redactDeep<T>(value: T, redact: Redactor): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => redactDeep(item, redact)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, redactDeep(item, redact)])) as T;
  }
  return value;
}
