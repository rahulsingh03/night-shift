/** The brief's rule: never put full suite output in a prompt. 20 KB, keeping the tail (the error). */
export const MAX_OUTPUT_CHARS = 20_000;

export function truncateOutput(text: string, maxChars: number = MAX_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  return `… [truncated; showing the last ${maxChars} of ${text.length} chars]\n${text.slice(-maxChars)}`;
}
