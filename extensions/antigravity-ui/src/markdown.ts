import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  leadingIndent,
  prefixMarkdown,
  stripLeadingBlankLines,
} from "../../../shared/ui/markdown-prefix.js";
import { USER_STRIP_SURFACE_RGB, agPaint, isNoColor, rgbBgAnsi } from "./palette.js";

export interface AntigravityMarkdownContext {
  readonly messageType: string;
  readonly availableWidth?: number;
}

const BG_RESET = "\x1b[49m";
const TRAILING_BLANK_LINES = /(?:\r?\n[ \t]*)+$/u;
const MIN_STRIP_WIDTH = 10;

const FENCE_START_RE = /^ {0,3}(`{3,}|~{3,})/;
const BULLET_LIST_RE = /^([ \t]*)([-+*])[ \t]+(.*)$/;
const ORDERED_LIST_RE = /^([ \t]*)(\d{1,9}[.)])[ \t]+(.*)$/;
const HEADING_OR_QUOTE_RE = /^[ \t]*(?:#{1,6}(?:[ \t]|$)|>)/;
const THEMATIC_BREAK_RE = /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const TABLE_DELIMITER_RE = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const LINK_REF_DEF_RE = /^ {0,3}\[(?:\\[\s\S]|[^\\\]])+\]:[ \t]*(?:<[^<>\r\n]*>|\S+)/;
const SETEXT_UNDERLINE_RE = /^[ \t]*(?:=+|-+)[ \t]*$/;

/**
 * Estimate the rendered visible width of a single inline-Markdown line without under-counting,
 * so right-edge strip padding never overflows `availableWidth` into an extra wrapped row.
 */
function approxInlineRenderedWidth(line: string): number {
  const normalized = line.replace(/\t/g, "   ");
  const stripped = normalized
    .replace(/`([^`\r\n]+)`/g, "$1")
    .replace(/\*\*([^*\r\n]+)\*\*/g, "$1")
    .replace(/__([^_\r\n]+)__/g, "$1")
    .replace(/~~([^~\r\n]+)~~/g, "$1");
  return visibleWidth(stripped);
}

/**
 * Wrap a logical user-message line to fit inside the Razor Strip while keeping inline
 * `` `code` ``, `**bold**`, `__bold__`, and `~~del~~` spans atomic for outer Markdown parsing.
 */
function wrapLineForStrip(line: string, firstMaxWidth: number, contMaxWidth: number): string[] {
  const normalized = line.replace(/\t/g, "   ");
  if (firstMaxWidth < 6 || contMaxWidth < 6) return [normalized];
  if (approxInlineRenderedWidth(normalized) <= firstMaxWidth) return [normalized];

  const tokens = normalized.match(/`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|[A-Za-z0-9_./:-]+|[ \t]+|./gu) ?? [normalized];
  const chunks: string[] = [];
  let current = "";
  let currentW = 0;
  let limit = firstMaxWidth;

  for (const tok of tokens) {
    const tokW = approxInlineRenderedWidth(tok);
    if (current.length === 0 && /^[ \t]+$/.test(tok)) continue;
    if (current.length > 0 && currentW + tokW > limit) {
      chunks.push(current.trimEnd());
      current = /^[ \t]+$/.test(tok) ? "" : tok;
      currentW = current ? tokW : 0;
      limit = contMaxWidth;
    } else {
      current += tok;
      currentW += tokW;
    }
  }
  if (current.length > 0 || chunks.length === 0) {
    chunks.push(current.trimEnd());
  }
  return chunks;
}

function isTableHeaderPair(header: string, delimiter: string | undefined): boolean {
  if (!delimiter) return false;
  if (!header.includes("|") && !delimiter.includes("|")) return false;
  return TABLE_DELIMITER_RE.test(delimiter);
}

/**
 * Render a user message as a compact full-width Razor Strip (`▎ > ...`) with a continuous
 * Google Blue left rail and `#232934` surface across paragraphs, blank lines, wrapped lines,
 * and list items, while preserving native CommonMark blocks (fenced/indented code, tables,
 * link reference definitions, headings, blockquotes, thematic breaks).
 */
function formatUserRazorStrip(markdown: string, availableWidth: number, theme: Theme): string {
  const paint = agPaint(theme);
  const bgOpen = rgbBgAnsi(USER_STRIP_SURFACE_RGB, paint.colorMode, false);
  if (!bgOpen) {
    return prefixMarkdown(markdown, { prefix: "**>** ", blockMode: "separate-line" });
  }

  const trimmed = stripLeadingBlankLines(markdown).replace(TRAILING_BLANK_LINES, "");
  if (!trimmed) return markdown;

  const userTextFg = theme.getFgAnsi("userMessageText");
  const rail = paint.fg("borderAccent", "▎");
  const firstLead = `${rail} ${paint.bold(paint.fg("accent", ">"))}${userTextFg} `;
  const firstLeadW = 4;
  const contLead = `${rail}${userTextFg}   `;
  const contLeadW = 4;

  const paintRow = (lead: string, leadW: number, body: string): string => {
    const bodyW = approxInlineRenderedWidth(body);
    const pad = Math.max(0, availableWidth - leadW - bodyW);
    return `${bgOpen}${lead}${body}${" ".repeat(pad)}${BG_RESET}`;
  };

  const rawLines = trimmed.split(/\r?\n/u);
  const blocks: string[] = [];
  let stripRows: Array<{ readonly text: string; readonly blank: boolean }> = [];
  let emittedFirst = false;

  const flushStrip = (): void => {
    while (stripRows.length > 0 && stripRows[stripRows.length - 1]!.blank) {
      stripRows.pop();
    }
    if (stripRows.length === 0) return;
    blocks.push(stripRows.map((row) => row.text).join("  \n"));
    stripRows = [];
  };

  const emitNativeBlock = (blockText: string, needsOpenerBefore: boolean): void => {
    flushStrip();
    if (needsOpenerBefore && !emittedFirst) {
      blocks.push(paintRow(firstLead, firstLeadW, ""));
      emittedFirst = true;
    }
    blocks.push(blockText);
  };

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i]!;

    // Fenced code blocks (` ``` ` / `~~~`) stay native for syntax highlighting and literal punctuation.
    const fenceMatch = FENCE_START_RE.exec(rawLine);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      const fenceLines = [rawLine];
      while (i + 1 < rawLines.length) {
        i += 1;
        const nextLine = rawLines[i]!;
        fenceLines.push(nextLine);
        if (closeRe.test(nextLine)) break;
      }
      emitNativeBlock(fenceLines.join("\n"), true);
      continue;
    }

    // Link reference definitions must remain raw top-level lines so references resolve.
    if (LINK_REF_DEF_RE.test(rawLine)) {
      emitNativeBlock(rawLine, false);
      continue;
    }

    // GFM tables stay native so column borders and alignment render cleanly.
    if (isTableHeaderPair(rawLine, rawLines[i + 1])) {
      const tableLines = [rawLine, rawLines[i + 1]!];
      i += 1;
      while (i + 1 < rawLines.length && rawLines[i + 1]!.trim() !== "" && rawLines[i + 1]!.includes("|")) {
        i += 1;
        tableLines.push(rawLines[i]!);
      }
      emitNativeBlock(tableLines.join("\n"), true);
      continue;
    }

    // Setext headings (`Title\n===` / `Title\n---`) stay native.
    if (rawLine.trim() !== "" && i + 1 < rawLines.length && SETEXT_UNDERLINE_RE.test(rawLines[i + 1]!)) {
      emitNativeBlock(`${rawLine}\n${rawLines[i + 1]!}`, true);
      i += 1;
      continue;
    }

    // Blank lines stay inside an active strip to keep paragraphs and lists visually unified.
    if (rawLine.trim() === "") {
      if (stripRows.length > 0) {
        stripRows.push({ text: paintRow(`${rail}${userTextFg}`, 1, ""), blank: true });
      }
      continue;
    }

    // Indented code blocks (>= 4 cols), thematic breaks, ATX headings, and blockquotes stay native.
    if (leadingIndent(rawLine) >= 4 || THEMATIC_BREAK_RE.test(rawLine) || HEADING_OR_QUOTE_RE.test(rawLine)) {
      emitNativeBlock(rawLine, true);
      continue;
    }

    // Bullet list items (`- `, `* `, `+ `) stay inside the continuous strip with themed bullets.
    const bulletMatch = BULLET_LIST_RE.exec(rawLine);
    if (bulletMatch) {
      const indent = bulletMatch[1]!.replace(/\t/g, "   ");
      const marker = paint.fg("mdListBullet", bulletMatch[2]!);
      const body = bulletMatch[3]!;
      const itemLead = `${rail} ${indent}${marker}${userTextFg} `;
      const itemLeadW = 2 + indent.length + 2;
      const itemContLead = `${rail} ${indent}${userTextFg}  `;
      const wrapped = wrapLineForStrip(body, Math.max(6, availableWidth - itemLeadW), Math.max(6, availableWidth - itemLeadW));
      wrapped.forEach((chunk, idx) => {
        stripRows.push({ text: paintRow(idx === 0 ? itemLead : itemContLead, itemLeadW, chunk), blank: false });
      });
      emittedFirst = true;
      continue;
    }

    // Ordered list items (`1. `, `2) `) stay inside the continuous strip with themed numbers.
    const orderedMatch = ORDERED_LIST_RE.exec(rawLine);
    if (orderedMatch) {
      const indent = orderedMatch[1]!.replace(/\t/g, "   ");
      const marker = paint.fg("mdListBullet", orderedMatch[2]!);
      const markerW = orderedMatch[2]!.length;
      const body = orderedMatch[3]!;
      const itemLead = `${rail} ${indent}${marker}${userTextFg} `;
      const itemLeadW = 2 + indent.length + markerW + 1;
      const itemContLead = `${rail} ${indent}${userTextFg}${" ".repeat(markerW + 1)}`;
      const wrapped = wrapLineForStrip(body, Math.max(6, availableWidth - itemLeadW), Math.max(6, availableWidth - itemLeadW));
      wrapped.forEach((chunk, idx) => {
        stripRows.push({ text: paintRow(idx === 0 ? itemLead : itemContLead, itemLeadW, chunk), blank: false });
      });
      emittedFirst = true;
      continue;
    }

    const lead = emittedFirst ? contLead : firstLead;
    const leadW = emittedFirst ? contLeadW : firstLeadW;
    const wrapped = wrapLineForStrip(rawLine, Math.max(6, availableWidth - leadW), Math.max(6, availableWidth - contLeadW));
    wrapped.forEach((chunk, idx) => {
      stripRows.push({ text: paintRow(idx === 0 ? lead : contLead, idx === 0 ? leadW : contLeadW, chunk), blank: false });
    });
    emittedFirst = true;
  }

  flushStrip();
  return blocks.join("\n\n");
}

/**
 * Format Antigravity transcript Markdown.
 * - User messages echo the `>` composer prompt inside a compact full-width Razor Strip in color mode,
 *   and fall back to blockquote-safe `**>** ` under `NO_COLOR=1` or when no live theme is attached.
 * - Assistant and thinking messages use `✦ ` and `✧ ` prefixes.
 */
export function formatAntigravityMarkdown(
  markdown: string,
  context: AntigravityMarkdownContext,
  theme?: Theme,
): string {
  if (context.messageType === "user") {
    if (!markdown.trim()) return markdown;
    const width = context.availableWidth;
    if (!theme || isNoColor() || (width !== undefined && width < MIN_STRIP_WIDTH)) {
      return prefixMarkdown(markdown, { prefix: "**>** ", blockMode: "separate-line" });
    }
    return formatUserRazorStrip(markdown, width ?? 80, theme);
  }
  if (context.messageType === "assistant") return prefixMarkdown(markdown, { prefix: "✦ ", blockMode: "omit-prefix" });
  if (context.messageType === "assistant-thinking") return prefixMarkdown(markdown, { prefix: "✧ ", blockMode: "omit-prefix" });
  return markdown;
}

export function createAntigravityMarkdownTransformer(getTheme: () => Theme | undefined) {
  return (markdown: string, context: AntigravityMarkdownContext): string => (
    formatAntigravityMarkdown(markdown, context, getTheme())
  );
}
