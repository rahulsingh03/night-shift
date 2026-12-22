/** Formatting shared by the HTML, Markdown and notification renderers. Times are shown in UTC, labelled. */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

export function clockUtc(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "time not recorded" : `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

export function dateUtc(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "date not recorded" : `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** `T+hh:mm` since `startIso`, never negative. */
export function relativeTime(iso: string, startIso: string): string {
  const minutes = Math.max(0, Math.floor((Date.parse(iso) - Date.parse(startIso)) / 60000));
  if (Number.isNaN(minutes)) return "T+--:--";
  return `T+${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

export function duration(seconds: number): string {
  const minutes = Math.max(0, Math.round(seconds / 60));
  return `${Math.floor(minutes / 60)} h ${minutes % 60} m`;
}

export function percent(share: number): string {
  const value = share * 100;
  return `${Number.isInteger(value) ? value : value.toFixed(1)}%`;
}

export function plural(count: number, one: string, many: string = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The class and method of a test id, e.g. `StockRebuildTest::it refuses ...`. */
export function shortTestName(testId: string): string {
  const [classPart = testId, ...rest] = testId.split("::");
  const className = classPart.split(/[\\/]/).at(-1) ?? classPart;
  return rest.length > 0 ? `${className}::${rest.join("::")}` : className;
}

/** Tests the team planted on purpose (tests/Flaky) to prove Night Shift works. */
export function isPlanted(testId: string): boolean {
  return /^tests[\\/]flaky[\\/]/i.test(testId) || /[\\/]tests[\\/]flaky[\\/]/i.test(testId);
}

export const PLANTED_LABEL = "planted by the team";
export const PLANTED_DISCLOSURE =
  "Tests under tests/Flaky were planted by the team on purpose, to check that Night Shift finds and fixes known flakes; they are labelled wherever they appear.";
