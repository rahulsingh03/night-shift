import type { TestCaseResult, TestCaseStatus } from "./types.js";

/** Reverses the five XML entities PHPUnit's JUnit writer uses in attribute and text values. */
function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, "&");
}

/** A single bounded character class with no nested quantifiers or alternation: not a ReDoS risk. */
function readAttribute(openingTagText: string, name: string): string | undefined {
  const match = new RegExp(`${name}="([^"]*)"`).exec(openingTagText);
  return match ? unescapeXml(match[1] ?? "") : undefined;
}

const MAX_MESSAGE_CHARS = 1_000;

function truncate(message: string): string {
  return message.length > MAX_MESSAGE_CHARS
    ? `${message.slice(0, MAX_MESSAGE_CHARS)}… [truncated ${message.length - MAX_MESSAGE_CHARS} chars]`
    : message;
}

type OutcomeTag = "failure" | "error" | "skipped";

/** Finds a <failure>/<error>/<skipped> child inside one <testcase>'s body, by plain indexOf scanning. */
function findOutcome(body: string, tag: OutcomeTag): { attrsText: string; text: string } | null {
  const openStart = body.indexOf(`<${tag}`);
  if (openStart === -1) return null;
  const openEnd = body.indexOf(">", openStart);
  if (openEnd === -1) return null;
  const selfClosing = body[openEnd - 1] === "/";
  const attrsText = body.slice(openStart + tag.length + 1, selfClosing ? openEnd - 1 : openEnd);
  if (selfClosing) return { attrsText, text: "" };

  const closeTag = `</${tag}>`;
  const closeStart = body.indexOf(closeTag, openEnd + 1);
  const text = closeStart === -1 ? "" : body.slice(openEnd + 1, closeStart);
  return { attrsText, text };
}

function readOutcomeMessage(body: string, tag: OutcomeTag): string | undefined {
  const outcome = findOutcome(body, tag);
  if (!outcome) return undefined;
  const attrMessage = readAttribute(outcome.attrsText, "message");
  const textMessage = outcome.text.trim();
  return truncate(unescapeXml(attrMessage || textMessage || tag));
}

/** True when `openEnd` (the index of a tag's closing '>') ends a self-closing tag ("...zzz/>"). */
function isSelfClosing(xml: string, openEnd: number): boolean {
  return xml[openEnd - 1] === "/";
}

/**
 * Parses PHPUnit's --log-junit XML into one TestCaseResult per <testcase>, by plain indexOf
 * scanning rather than a single backtracking-prone regex: PHPUnit's JUnit output never nests a
 * <testcase> inside another, so finding each "<testcase" ... ">" opening tag and then, unless it
 * is self-closing, its very next "</testcase>" is enough, and it is linear in the input's length
 * with no catastrophic-backtracking risk.
 */
export function parseJUnitXml(xml: string): TestCaseResult[] {
  const results: TestCaseResult[] = [];
  const OPEN_TAG = "<testcase";
  const CLOSE_TAG = "</testcase>";

  let cursor = 0;
  for (;;) {
    const openStart = xml.indexOf(OPEN_TAG, cursor);
    if (openStart === -1) break;
    const openEnd = xml.indexOf(">", openStart);
    if (openEnd === -1) break; // malformed trailing fragment; nothing more to parse

    const selfClosing = isSelfClosing(xml, openEnd);
    const attrsEnd = selfClosing ? openEnd - 1 : openEnd;
    const openingAttrs = xml.slice(openStart + OPEN_TAG.length, attrsEnd);

    let body = "";
    let next = openEnd + 1;
    if (!selfClosing) {
      const closeStart = xml.indexOf(CLOSE_TAG, openEnd + 1);
      if (closeStart === -1) break; // malformed trailing fragment; nothing more to parse
      body = xml.slice(openEnd + 1, closeStart);
      next = closeStart + CLOSE_TAG.length;
    }
    cursor = next;

    const name = readAttribute(openingAttrs, "name") ?? "";
    const classname = readAttribute(openingAttrs, "class") ?? readAttribute(openingAttrs, "classname") ?? "";
    const file = readAttribute(openingAttrs, "file");

    let status: TestCaseStatus = "passed";
    let message: string | undefined;
    if (body.includes("<error")) {
      status = "error";
      message = readOutcomeMessage(body, "error");
    } else if (body.includes("<failure")) {
      status = "failed";
      message = readOutcomeMessage(body, "failure");
    } else if (body.includes("<skipped")) {
      status = "skipped";
      message = readOutcomeMessage(body, "skipped");
    }

    results.push({
      name,
      classname,
      status,
      ...(message !== undefined ? { message } : {}),
      ...(file !== undefined ? { file } : {}),
    });
  }
  return results;
}

/** Builds the Hunter/QueueStore test_id for a parsed case: "<classname>::<name>". */
export function testId(testCase: Pick<TestCaseResult, "classname" | "name">): string {
  return `${testCase.classname}::${testCase.name}`;
}
