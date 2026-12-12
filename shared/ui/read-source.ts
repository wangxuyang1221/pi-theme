import { extractResultText } from "./explore-output.js";
import type { ReadRow } from "./read-groups.js";

export interface ReadSource {
  text: string;
  notice: string;
  lineCount: number;
}

export const EMPTY_READ_SOURCE: ReadSource = { text: "", notice: "", lineCount: 0 };

/** Interpret Pi's truncation and pagination notices before cleaning or slicing source lines. */
function parseReadSource(member: ReadRow): { text: string; notice: string; lineCount?: number } {
  const text = extractResultText(member.content);
  if (member.status === "failed" || !text) {
    return { text, notice: "", lineCount: 0 };
  }

  const truncation = member.details?.truncation;
  if (truncation?.truncated) {
    if (truncation.firstLineExceedsLimit) {
      return { text: "", notice: text, lineCount: 0 };
    }
    if (typeof truncation.content === "string" && text.startsWith(`${truncation.content}\n\n[Showing lines `)) {
      return {
        text: truncation.content,
        notice: text.slice(truncation.content.length + 2),
        lineCount: truncation.outputLines,
      };
    }
  }

  const footer = text.lastIndexOf("\n\n[");
  if (member.limit !== undefined && footer >= 0) {
    const notice = text.slice(footer + 2);
    const match = notice.match(/^\[\d+ more lines in file\. Use offset=(\d+) to continue\.\]$/u);
    if (match && Number(match[1]) === (member.offset ?? 1) + member.limit) {
      const sourceText = text.slice(0, footer);
      return { text: sourceText, notice, lineCount: member.limit };
    }
  }

  return { text, notice: "" };
}

export function splitReadSource(member: ReadRow): ReadSource {
  const { text, notice, lineCount } = parseReadSource(member);
  return { text, notice, lineCount: lineCount ?? countSourceLines(text) };
}

function countSourceLines(text: string): number {
  if (!text) return 0;
  let total = text.endsWith("\n") ? 0 : 1;
  for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) total++;
  return total;
}

/** A trailing empty segment is a numbered blank line only if Pi included it in the selection. */
export function readHead(text: string, limit: number, lineCount = 0): string[] {
  const lines = text.split("\n", limit + 1);
  if (lines.length > limit || (lines.at(-1) === "" && lines.length > lineCount)) lines.pop();
  return lines;
}

export function readSourceKey(row: ReadRow): string {
  const cache = row.cache;
  return [
    "read-source",
    cache.identity(row),
    row.revision,
    row.status,
    row.offset,
    row.limit,
    row.content ? cache.identity(row.content) : -1,
    row.details ? cache.identity(row.details) : -1,
  ].join("\0");
}

/** Store the two strings together so the shared cache charges the source exactly once. */
export function cachedReadSource(row: ReadRow, key: string): ReadSource {
  const [text = "", notice = "", count] = row.cache.lines(key, () => {
    const source = parseReadSource(row);
    const parts = [source.text, source.notice];
    if (source.lineCount !== undefined) parts.push(String(source.lineCount));
    return parts;
  });
  const lineCount = count === undefined
    ? row.cache.count(key + "\0count", () => countSourceLines(text))
    : Number(count);
  return { text, notice, lineCount };
}
