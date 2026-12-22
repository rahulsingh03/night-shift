const FIELD = "ignoredFlaky=";

/** The verified event's field: a JSON list, because test names contain commas and brackets. */
export function ignoredFlakyField(names: readonly string[]): string {
  return `${FIELD}${JSON.stringify(names)}`;
}

/** Reads the names back from an event's detail; one cut short by the event size limit is dropped. */
export function parseIgnoredFlaky(detail: string): string[] {
  const at = detail.indexOf(`${FIELD}[`);
  if (at === -1) return [];
  const names: string[] = [];
  const jsonString = /"(?:[^"\\]|\\.)*"/y;
  jsonString.lastIndex = at + FIELD.length + 1;
  for (let match = jsonString.exec(detail); match; match = jsonString.exec(detail)) {
    names.push(JSON.parse(match[0]) as string);
    if (detail[jsonString.lastIndex] !== ",") break;
    jsonString.lastIndex += 1;
  }
  return names;
}
