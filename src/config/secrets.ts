/** Known key shapes: OpenAI/Anthropic/OpenRouter (sk-), AWS (AKIA), GitHub (ghp_ and friends). */
const KEY_PREFIX = /(?:^|[^a-z0-9])(?:sk-|akia|gh[pousr]_|github_pat_)/i;
const LONG_TOKEN = /[A-Za-z0-9+/_=]{20,}/g;

/**
 * True when a setting's value looks like a real credential: a known key prefix, or a run of 20+
 * characters mixing letters and digits (words, paths and model ids are broken up by - . : or space).
 */
export function looksLikeSecret(value: string): boolean {
  if (KEY_PREFIX.test(value)) return true;
  return (value.match(LONG_TOKEN) ?? []).some((run) => /[A-Za-z]/.test(run) && /\d/.test(run));
}
