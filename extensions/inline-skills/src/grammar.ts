import type { MentionSpan } from "../../../shared/ui/skill-mentions.js";
import type { SkillRecord } from "./catalog.js";

export const CJK_LETTER_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
export const CJK_PUNCT_RE = /[\u3000，．。、：；！？（）［］｛｝“”‘’…—《》「」『』【】〈〉〔〕〖〗・]/u;
export const SKILL_CHAR_RE = /[A-Za-z0-9._-]/;
export const RIGHT_NO_SPACE_PUNCT_RE = /[\s.,;:!?)\]}>_*~"'`，。、：；！？）》」』】]/u;

const ASCII_LETTER_RE = /[A-Za-z]/;
const ALLOWED_ASCII_LEFT_RE = /[\s([{<"'.,;:!?]/;
const URL_STOP_CHAR_RE = new RegExp(`[\\s<>"'\`)\\]}]|${CJK_PUNCT_RE.source}`, "u");

export interface ActiveTriggerContext {
  sigil: "$" | "＄" | "￥";
  sigilCol: number;
  query: string;
  prefix: string;
  beforeSigil: string;
  leftIsCjkLetter: boolean;
  /** True when the host's native `autocompleteBoundaryRegex` will not auto-trigger here. */
  needsSupplementalTrigger: boolean;
}

interface OffsetRange {
  start: number;
  end: number;
}

function isLeftBoundary(prev: string | undefined): boolean {
  if (prev === undefined) return true;
  if (prev === "\\" || prev === "$" || prev === "＄" || prev === "￥") return false;
  if (/[A-Za-z0-9_/:=-]/.test(prev)) return false;
  return ALLOWED_ASCII_LEFT_RE.test(prev) || CJK_PUNCT_RE.test(prev) || CJK_LETTER_RE.test(prev);
}

/**
 * Check whether Pi's native `Editor` trigger pattern (`(?:^|whitespace|cjkPunct)[([{<`]*`)
 * automatically triggers at `sigilCol`.
 */
function hostAutoTriggersAt(beforeSigil: string): boolean {
  let i = beforeSigil.length - 1;
  while (i >= 0 && "([{<`".includes(beforeSigil[i]!)) i--;
  if (i < 0) return true;
  const boundary = beforeSigil[i]!;
  return /\s/.test(boundary) || CJK_PUNCT_RE.test(boundary);
}

function matchUrlLength(text: string, index: number): number {
  const c0 = text.charCodeAt(index);
  if (c0 !== 0x68 && c0 !== 0x48) return 0; // 'h' / 'H'
  if (!/^https?:\/\//i.test(text.slice(index, index + 8))) return 0;
  let end = index + 8;
  while (end < text.length && !URL_STOP_CHAR_RE.test(text[end]!)) end++;
  return end > index + 8 ? end - index : 0;
}

function mergeSortedRanges(ranges: OffsetRange[]): OffsetRange[] {
  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: OffsetRange[] = [ranges[0]!];
  for (let i = 1; i < ranges.length; i++) {
    const prev = merged[merged.length - 1]!;
    const curr = ranges[i]!;
    if (curr.start <= prev.end) {
      if (curr.end > prev.end) prev.end = curr.end;
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

function isInsideSortedRanges(pos: number, ranges: readonly OffsetRange[]): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const range = ranges[mid]!;
    if (pos < range.start) hi = mid - 1;
    else if (pos >= range.end) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Compute CommonMark 4-column tab-stop indentation width starting at `startCol`. */
function leadingIndentCols(str: string, startCol = 0): { cols: number; index: number } {
  let col = startCol;
  let index = 0;
  while (index < str.length) {
    const ch = str[index]!;
    if (ch === " ") {
      col += 1;
      index += 1;
    } else if (ch === "\t") {
      col += 4 - (col % 4);
      index += 1;
    } else {
      break;
    }
  }
  return { cols: col - startCol, index };
}

function measureTabExpandedWidth(str: string, startCol = 0): number {
  let col = startCol;
  for (let i = 0; i < str.length; i++) {
    col += str[i] === "\t" ? 4 - (col % 4) : 1;
  }
  return col - startCol;
}

/** Strip up to `maxDepth` leading CommonMark blockquote markers (`>`), returning stripped count and column offset. */
function stripBlockquotePrefix(line: string, maxDepth = Infinity): { depth: number; col: number; rest: string } {
  let depth = 0;
  let idx = 0;
  let col = 0;
  while (depth < maxDepth) {
    const lead = leadingIndentCols(line.slice(idx), col);
    if (lead.cols > 3) break;
    const gtIdx = idx + lead.index;
    if (line[gtIdx] !== ">") break;
    col += lead.cols + 1;
    idx = gtIdx + 1;
    // Consume optional single space after `>` (or leave tab to expand from current col).
    if (line[idx] === " ") {
      col += 1;
      idx += 1;
    }
    depth += 1;
  }
  return { depth, col, rest: line.slice(idx) };
}

function matchFenceOpener(content: string, startCol: number): { char: string; len: number; contentIndent: number } | null {
  // Strip optional list marker (e.g. `- ```sh`, `1. ```ts`, `> - ~~~sh`) and record its tab-expanded content indent.
  const listMatch = content.match(/^([ \t]*(?:[-+*]|\d+[.)])[ \t]+)(.*)$/);
  const contentIndent = listMatch ? measureTabExpandedWidth(listMatch[1]!, startCol) : 0;
  const rest = listMatch ? listMatch[2]! : content;
  const indent = leadingIndentCols(rest, startCol + contentIndent);
  if (indent.cols > 3) return null;
  const match = rest.slice(indent.index).match(/^(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  const char = match[1]![0]!;
  const info = match[2] ?? "";
  // Per CommonMark §4.5, backtick fence info strings cannot contain backticks (so ```` ```echo ok``` ```` is inline code).
  if (char === "`" && info.includes("`")) return null;
  return { char, len: match[1]!.length, contentIndent };
}

function isFenceCloser(trimmed: string, fenceChar: string, fenceLen: number): boolean {
  let run = 0;
  while (run < trimmed.length && trimmed[run] === fenceChar) run++;
  if (run < fenceLen) return false;
  for (let i = run; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function findExcludedCodeRanges(text: string): OffsetRange[] {
  const fenceRanges: OffsetRange[] = [];
  const lines = text.split("\n");

  let openFence: { quoteDepth: number; char: string; len: number; contentIndent: number; blockStart: number; blockEnd: number } | null = null;
  let lineOffset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineEnd = lineOffset + line.length;

    if (openFence) {
      // Strip ONLY up to `openFence.quoteDepth` blockquote prefixes so a new unindented `>`
      // outside a list item properly exits the list item instead of being absorbed as deeper quote.
      const stripped = stripBlockquotePrefix(line, openFence.quoteDepth);
      const contentIndent = leadingIndentCols(stripped.rest, stripped.col);
      const isNonBlank = contentIndent.index < stripped.rest.length;
      const exitedQuote = stripped.depth < openFence.quoteDepth;
      const exitedListItem =
        openFence.contentIndent > 0
        && isNonBlank
        && contentIndent.cols < openFence.contentIndent;

      if (exitedQuote || exitedListItem) {
        fenceRanges.push({ start: openFence.blockStart, end: openFence.blockEnd });
        openFence = null;
      } else {
        openFence.blockEnd = lineEnd;
        const maxCloseIndent = openFence.contentIndent + 3;
        const trimmed = stripped.rest.slice(contentIndent.index);
        if (contentIndent.cols <= maxCloseIndent && isFenceCloser(trimmed, openFence.char, openFence.len)) {
          fenceRanges.push({ start: openFence.blockStart, end: openFence.blockEnd });
          openFence = null;
        }
        lineOffset = lineEnd + 1;
        continue;
      }
    }

    const bq = stripBlockquotePrefix(line);
    const opener = matchFenceOpener(bq.rest, bq.col);
    if (opener) {
      openFence = {
        quoteDepth: bq.depth,
        char: opener.char,
        len: opener.len,
        contentIndent: opener.contentIndent,
        blockStart: lineOffset,
        blockEnd: lineEnd,
      };
    }
    lineOffset = lineEnd + 1;
  }
  if (openFence) {
    fenceRanges.push({ start: openFence.blockStart, end: openFence.blockEnd });
  }

  // Pass 2: multi-backtick inline code spans across non-fenced text with monotonic fence cursor (O(N)).
  const ranges: OffsetRange[] = [...fenceRanges];
  let fenceIdx = 0;
  let pos = 0;
  while (pos < text.length) {
    while (fenceIdx < fenceRanges.length && fenceRanges[fenceIdx]!.end <= pos) fenceIdx++;
    if (fenceIdx < fenceRanges.length && pos >= fenceRanges[fenceIdx]!.start) {
      pos = fenceRanges[fenceIdx]!.end;
      continue;
    }
    if (text[pos] === "`") {
      let tickLen = 1;
      while (pos + tickLen < text.length && text[pos + tickLen] === "`") tickLen++;
      const nextFenceStart = fenceIdx < fenceRanges.length ? fenceRanges[fenceIdx]!.start : text.length;
      let j = pos + tickLen;
      let closed = -1;
      while (j < nextFenceStart) {
        if (text[j] === "\n" && text[j + 1] === "\n") break;
        if (text[j] === "`") {
          let run = 1;
          while (j + run < nextFenceStart && text[j + run] === "`") run++;
          if (run === tickLen) {
            closed = j + run;
            break;
          }
          j += run;
          continue;
        }
        j++;
      }
      if (closed !== -1) {
        ranges.push({ start: pos, end: closed });
        pos = closed;
        continue;
      }
      pos += tickLen;
      continue;
    }
    pos++;
  }

  return mergeSortedRanges(ranges);
}

/**
 * Report whether `text` contains a sigil that can start a committed mention (`$` or `＄`).
 * `￥` only opens autocomplete and never yields a `MentionSpan`, so callers may skip the
 * catalog snapshot and `findMentions` entirely when this returns false.
 */
export function hasMentionSigil(text: string): boolean {
  return text.includes("$") || text.includes("＄");
}

/**
 * Single source of truth for inline `$skill` mention detection across composer highlighting,
 * active-skill bar, runtime activation, and user-message Markdown transformation.
 */
export function findMentions(text: string, catalog: ReadonlyMap<string, SkillRecord>): MentionSpan[] {
  if (!text || catalog.size === 0 || !hasMentionSigil(text) || text.trimStart().startsWith("!")) return [];
  const excluded = findExcludedCodeRanges(text);
  const spans: MentionSpan[] = [];

  let rangeIdx = 0;
  let i = 0;
  while (i < text.length) {
    while (rangeIdx < excluded.length && excluded[rangeIdx]!.end <= i) rangeIdx++;
    if (rangeIdx < excluded.length && i >= excluded[rangeIdx]!.start) {
      i = excluded[rangeIdx]!.end;
      continue;
    }
    const urlLen = matchUrlLength(text, i);
    if (urlLen > 0) {
      i += urlLen;
      continue;
    }
    const ch = text[i]!;
    if (ch === "\\" && (text[i + 1] === "$" || text[i + 1] === "＄")) {
      i += 2;
      continue;
    }
    const prev = i > 0 && text[i - 1] !== "\n" ? text[i - 1] : undefined;
    if ((ch === "$" || ch === "＄") && isLeftBoundary(prev)) {
      let end = i + 1;
      while (end < text.length && SKILL_CHAR_RE.test(text[end]!)) end++;
      const rawToken = text.slice(i + 1, end);
      const nextChar = text[end];
      if (rawToken.length > 0 && nextChar !== "$" && nextChar !== "＄") {
        let matchedName: string | undefined;
        let matchedLen = 0;
        if (ASCII_LETTER_RE.test(rawToken) && catalog.has(rawToken)) {
          matchedName = rawToken;
          matchedLen = rawToken.length;
        } else {
          const trimmed = rawToken.replace(/[._-]+$/, "");
          if (trimmed.length > 0 && ASCII_LETTER_RE.test(trimmed) && catalog.has(trimmed)) {
            matchedName = trimmed;
            matchedLen = trimmed.length;
          }
        }
        if (matchedName) {
          const rec = catalog.get(matchedName)!;
          spans.push({
            start: i,
            end: i + 1 + matchedLen,
            name: matchedName,
            manualOnly: rec.manualOnly,
          });
          i = i + 1 + matchedLen;
          continue;
        }
      }
    }
    i++;
  }
  return spans;
}

/**
 * Inspect whether the cursor currently sits at the end of a completable `$` / `＄` / `￥` skill query.
 */
export function getActiveTriggerContext(
  lines: readonly string[],
  cursorLine: number,
  cursorCol: number,
): ActiveTriggerContext | null {
  if (lines.length === 0) return null;
  const line = lines[cursorLine] ?? "";
  const before = line.slice(0, cursorCol);

  // Cheap per-line sigil probe first: every later check only narrows to null, so the
  // full-draft join and code-range scan run only when a sigil sits right before the query.
  let idx = before.length - 1;
  while (idx >= 0 && SKILL_CHAR_RE.test(before[idx]!)) idx--;
  if (idx < 0) return null;
  const sigil = before[idx]!;
  if (sigil !== "$" && sigil !== "＄" && sigil !== "￥") return null;

  const fullText = lines.join("\n");
  if (fullText.trimStart().startsWith("!")) return null;

  let lineStartOffset = 0;
  for (let i = 0; i < cursorLine && i < lines.length; i++) {
    lineStartOffset += lines[i]!.length + 1;
  }

  const excluded = findExcludedCodeRanges(fullText);
  const absSigil = lineStartOffset + idx;
  const absCursorPrev = lineStartOffset + Math.max(0, cursorCol - 1);
  if (isInsideSortedRanges(absSigil, excluded) || (cursorCol > 0 && isInsideSortedRanges(absCursorPrev, excluded))) {
    return null;
  }

  for (let u = 0; u <= idx; u++) {
    const urlLen = matchUrlLength(line, u);
    if (urlLen > 0) {
      if (idx >= u && idx < u + urlLen) return null;
      u += urlLen - 1;
    }
  }

  const prev = idx > 0 ? before[idx - 1] : undefined;
  if (!isLeftBoundary(prev)) return null;
  const beforeSigil = before.slice(0, idx);
  const query = before.slice(idx + 1);
  return {
    sigil,
    sigilCol: idx,
    query,
    prefix: before.slice(idx),
    beforeSigil,
    leftIsCjkLetter: prev !== undefined && CJK_LETTER_RE.test(prev),
    needsSupplementalTrigger: !hostAutoTriggersAt(beforeSigil),
  };
}

/**
 * Wrap resolved `$skill` tokens in CommonMark inline code so Pi's Markdown LaTeX tokenizer
 * does not swallow `$` pairs or break trailing bold/italic formatting, while preserving the
 * exact original sigil (`$` or `＄`) and rendering with `mdCode`.
 */
export function wrapMentionsAsInlineCode(markdown: string, catalog: ReadonlyMap<string, SkillRecord>): string {
  const spans = findMentions(markdown, catalog);
  if (spans.length === 0) return markdown;
  let out = "";
  let cursor = 0;
  for (const s of spans) {
    if (s.start < cursor) continue;
    out += markdown.slice(cursor, s.start);
    out += `\`${markdown.slice(s.start, s.end)}\``;
    cursor = s.end;
  }
  out += markdown.slice(cursor);
  return out;
}
