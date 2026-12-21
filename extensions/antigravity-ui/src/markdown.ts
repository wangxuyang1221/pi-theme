import type { Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, stripTerminalSequences, visibleWidth, type MarkdownTheme } from "@earendil-works/pi-tui";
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
const LIST_ITEM_RE = /^([ \t]*)([-+*]|\d{1,9}[.)])[ \t]+(.*)$/;
const ATX_HEADING_RE = /^[ \t]*#{1,6}(?:[ \t]|$)/;
const BLOCKQUOTE_RE = /^[ \t]*>/;
const THEMATIC_BREAK_RE = /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const TABLE_DELIMITER_RE = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const LINK_REF_INLINE_RE = /^ {0,3}\[(?:\\[\s\S]|[^\\\]])+\]:[ \t]*(?:<[^<>\r\n]*>|\S+)/;
const LINK_REF_HEADER_RE = /^ {0,3}\[(?:\\[\s\S]|[^\\\]])+\]:[ \t]*$/;
const LINK_REF_TARGET_RE = /^[ \t]*(?:<[^<>\r\n]*>|\S+)/;
const SETEXT_UNDERLINE_RE = /^[ \t]*(?:=+|-+)[ \t]*$/;
const INLINE_MD_CHARS_RE = /[`*_~[\]\\$<>]/;

const identity = (text: string): string => text;
const MEASURE_MD_THEME: MarkdownTheme = {
  heading: identity,
  link: identity,
  linkUrl: identity,
  code: identity,
  codeBlock: identity,
  codeBlockBorder: identity,
  quote: identity,
  quoteBorder: identity,
  hr: identity,
  listBullet: identity,
  bold: identity,
  italic: identity,
  strikethrough: identity,
  underline: identity,
};

/**
 * Measure the exact rendered visible width of a single inline-Markdown segment using Pi's
 * own Markdown renderer so inline code, emphasis, links, and escapes match runtime output.
 */
function measureInlineRenderedWidth(segment: string, linkRefPrefix = ""): number {
  const normalized = segment.replace(/\t/g, "   ");
  if (!normalized) return 0;
  if (!INLINE_MD_CHARS_RE.test(normalized)) return visibleWidth(normalized);
  // Prepend a 2-column sentinel (`x `) so leading block characters stay inline while
  // leading underscore emphasis (`_em_`, `__strong__`) still sits at a word boundary.
  const source = linkRefPrefix ? `${linkRefPrefix}\n\nx ${normalized}` : `x ${normalized}`;
  const rendered = new Markdown(source, 0, 0, MEASURE_MD_THEME, undefined, {
    preserveOrderedListMarkers: true,
    preserveBackslashEscapes: true,
  }).render(100_000);
  const first = rendered.find((line) => stripTerminalSequences(line).trim().length > 0);
  if (!first) return visibleWidth(normalized);
  return Math.max(0, visibleWidth(stripTerminalSequences(first).trimEnd()) - 2);
}

const TRAILING_SGR_RE = /(?:\x1b\[[0-9;]*m)+$/;
const CSI_SEQ_RE = /^\x1b\[[0-9;?]*[ -/]*[@-~]/;
const RESET_SGR_RE = /^\x1b\[(?:0|2[234789]|39|49|59)m$/;

/** Split an overlong plain string or single-backtick code span into width-bounded pieces without breaking ANSI CSI sequences. */
function splitOverlongToken(
  token: string,
  firstBudget: number,
  contBudget: number,
): string[] {
  const trailingMatch = TRAILING_SGR_RE.exec(token);
  const trailingSgr = trailingMatch ? trailingMatch[0] : "";
  const core = trailingSgr ? token.slice(0, token.length - trailingSgr.length) : token;
  const isCodeSpan = core.length >= 3 && core.startsWith("`") && core.endsWith("`") && !core.slice(1, -1).includes("`");
  const raw = isCodeSpan ? core.slice(1, -1) : core;
  const pieces: string[] = [];
  let buf = "";
  let bufW = 0;
  let pendingAnsi = "";
  let limit = Math.max(1, firstBudget);

  const wrapPiece = (content: string, isLast: boolean): string => {
    if (isCodeSpan) return `\`${content}\`${trailingSgr}`;
    return isLast ? `${content}${trailingSgr}` : content;
  };

  for (let i = 0; i < raw.length; ) {
    if (raw.charCodeAt(i) === 0x1b) {
      const csi = CSI_SEQ_RE.exec(raw.slice(i));
      if (csi) {
        const seq = csi[0];
        if (bufW > 0 && RESET_SGR_RE.test(seq)) {
          buf += seq;
        } else {
          pendingAnsi += seq;
        }
        i += seq.length;
        continue;
      }
    }
    const cp = raw.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    const chW = visibleWidth(ch);
    if (bufW > 0 && bufW + chW > limit) {
      pieces.push(wrapPiece(buf, false));
      buf = `${pendingAnsi}${ch}`;
      bufW = chW;
      pendingAnsi = "";
      limit = Math.max(1, contBudget);
    } else {
      buf += `${pendingAnsi}${ch}`;
      bufW += chW;
      pendingAnsi = "";
    }
  }
  if (pendingAnsi) {
    buf += pendingAnsi;
  }
  if (buf.length > 0) {
    pieces.push(wrapPiece(buf, true));
  }
  return pieces;
}

/**
 * Wrap a logical user-message line to fit inside the Razor Strip while keeping short inline
 * Markdown spans (and any trailing SGR foreground restore) atomic and splitting overlong tokens cleanly.
 */
function wrapLineForStrip(line: string, firstMaxWidth: number, contMaxWidth: number, linkRefPrefix = ""): string[] {
  const normalized = line.replace(/\t/g, "   ");
  if (measureInlineRenderedWidth(normalized, linkRefPrefix) <= firstMaxWidth) return [normalized];

  const tokens = normalized.match(
    /`[^`]+`(?:\x1b\[[0-9;]*m)*|\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|\[[^\]]+\]\([^)]+\)|\[[^\]]+\]|\x1b\[[0-9;]*m|[^\s[\]`*_~\x1b]+|[ \t]+|./gu,
  ) ?? [normalized];
  const chunks: string[] = [];
  let current = "";
  let currentW = 0;
  let limit = firstMaxWidth;

  for (const tok of tokens) {
    if (current.length === 0 && /^[ \t]+$/.test(tok)) continue;
    const tokW = measureInlineRenderedWidth(tok, linkRefPrefix);

    if (currentW + tokW <= limit) {
      current += tok;
      currentW += tokW;
      continue;
    }

    // Token fits cleanly on a fresh continuation line: break before it.
    if (current.length > 0 && tokW <= contMaxWidth) {
      chunks.push(current.trimEnd());
      current = /^[ \t]+$/.test(tok) ? "" : tok;
      currentW = current ? tokW : 0;
      limit = contMaxWidth;
      continue;
    }

    // Overlong token (e.g. long file path, URL, or inline code): split across lines without leaving an empty lead row.
    const remaining = limit - currentW;
    const startInline = current.length === 0 || remaining >= 4;
    if (!startInline) {
      chunks.push(current.trimEnd());
      current = "";
      currentW = 0;
      limit = contMaxWidth;
    }
    const firstBudget = startInline ? Math.max(1, limit - currentW) : contMaxWidth;
    const pieces = splitOverlongToken(tok, firstBudget, contMaxWidth);
    for (let p = 0; p < pieces.length; p++) {
      const piece = pieces[p]!;
      if (p === 0 && startInline) {
        current += piece;
        currentW += measureInlineRenderedWidth(piece, linkRefPrefix);
        if (pieces.length > 1) {
          chunks.push(current.trimEnd());
          current = "";
          currentW = 0;
          limit = contMaxWidth;
        }
      } else if (p < pieces.length - 1) {
        chunks.push(piece);
        limit = contMaxWidth;
      } else {
        current = piece;
        currentW = measureInlineRenderedWidth(piece, linkRefPrefix);
        limit = contMaxWidth;
      }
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
  const promptGlyph = paint.bold(paint.fg("accent", ">"));
  const firstLead = `${rail} ${promptGlyph}${userTextFg} `;
  const firstLeadW = 4;
  const contLead = `${rail}${userTextFg}   `;
  const contLeadW = 4;

  const rawLines = trimmed.split(/\r?\n/u);
  const linkRefDefs: string[] = [];
  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx]!;
    if (LINK_REF_INLINE_RE.test(line)) {
      linkRefDefs.push(line);
    } else if (LINK_REF_HEADER_RE.test(line) && idx + 1 < rawLines.length && LINK_REF_TARGET_RE.test(rawLines[idx + 1]!)) {
      linkRefDefs.push(`${line}\n${rawLines[idx + 1]!}`);
      idx += 1;
    }
  }
  const linkRefPrefix = linkRefDefs.join("\n");

  const paintRow = (lead: string, leadW: number, body: string): string => {
    const bodyW = measureInlineRenderedWidth(body, linkRefPrefix);
    const pad = Math.max(0, availableWidth - leadW - bodyW);
    return `${bgOpen}${lead}${body}${" ".repeat(pad)}${BG_RESET}`;
  };

  const blocks: string[] = [];
  let stripRows: Array<{ readonly text: string; readonly blank: boolean }> = [];
  let emittedFirst = false;
  let listStartedMessage = false;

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

    // Link reference definitions (single-line or wrapped onto the next line) stay raw top-level blocks.
    if (LINK_REF_INLINE_RE.test(rawLine)) {
      emitNativeBlock(rawLine, false);
      continue;
    }
    if (LINK_REF_HEADER_RE.test(rawLine) && i + 1 < rawLines.length && LINK_REF_TARGET_RE.test(rawLines[i + 1]!)) {
      emitNativeBlock(`${rawLine}\n${rawLines[i + 1]!}`, false);
      i += 1;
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

    // Consecutive indented code lines (>= 4 cols, including internal blank lines) stay intact as one block.
    if (leadingIndent(rawLine) >= 4) {
      const codeLines = [rawLine];
      while (i + 1 < rawLines.length) {
        const next = rawLines[i + 1]!;
        if (leadingIndent(next) >= 4) {
          i += 1;
          codeLines.push(next);
          continue;
        }
        if (next.trim() === "") {
          let look = i + 2;
          while (look < rawLines.length && rawLines[look]!.trim() === "") look += 1;
          if (look < rawLines.length && leadingIndent(rawLines[look]!) >= 4) {
            i += 1;
            codeLines.push(next);
            continue;
          }
        }
        break;
      }
      emitNativeBlock(codeLines.join("\n"), true);
      continue;
    }

    // Consecutive blockquote lines (including nested fences inside quotes) stay intact as one block.
    if (BLOCKQUOTE_RE.test(rawLine)) {
      const quoteLines = [rawLine];
      while (i + 1 < rawLines.length && BLOCKQUOTE_RE.test(rawLines[i + 1]!)) {
        i += 1;
        quoteLines.push(rawLines[i]!);
      }
      emitNativeBlock(quoteLines.join("\n"), true);
      continue;
    }

    // Thematic breaks and ATX headings stay native.
    if (THEMATIC_BREAK_RE.test(rawLine) || ATX_HEADING_RE.test(rawLine)) {
      emitNativeBlock(rawLine, true);
      continue;
    }

    // Unordered (`-`, `*`, `+`) and ordered (`1.`, `2)`) list items stay inside the continuous strip.
    // Normalize `*` bullets to `-` so adjacent items never trigger cross-line Markdown emphasis.
    const listMatch = LIST_ITEM_RE.exec(rawLine);
    if (listMatch) {
      const indent = listMatch[1]!.replace(/\t/g, "   ");
      const rawMarker = listMatch[2]!;
      const displayMarker = rawMarker === "*" ? "-" : rawMarker;
      const styledMarker = paint.fg("mdListBullet", displayMarker);
      const body = listMatch[3]!;
      const usePrompt = !emittedFirst;
      if (usePrompt) listStartedMessage = true;
      const leadPrefix = usePrompt
        ? `${rail} ${promptGlyph}${userTextFg} `
        : listStartedMessage
          ? `${rail}${userTextFg}   `
          : `${rail} `;
      const leadPrefixW = usePrompt || listStartedMessage ? 4 : 2;
      const itemLead = `${leadPrefix}${indent}${styledMarker}${userTextFg} `;
      const itemLeadW = leadPrefixW + indent.length + displayMarker.length + 1;
      const itemContLead = `${rail}${userTextFg} ${" ".repeat(leadPrefixW - 2 + indent.length + displayMarker.length + 1)}`;
      const wrapped = wrapLineForStrip(body, Math.max(6, availableWidth - itemLeadW), Math.max(6, availableWidth - itemLeadW), linkRefPrefix);
      wrapped.forEach((chunk, idx) => {
        stripRows.push({ text: paintRow(idx === 0 ? itemLead : itemContLead, itemLeadW, chunk), blank: false });
      });
      emittedFirst = true;
      continue;
    }

    const lead = emittedFirst ? contLead : firstLead;
    const leadW = emittedFirst ? contLeadW : firstLeadW;
    const wrapped = wrapLineForStrip(rawLine, Math.max(6, availableWidth - leadW), Math.max(6, availableWidth - contLeadW), linkRefPrefix);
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
