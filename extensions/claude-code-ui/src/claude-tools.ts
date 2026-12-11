import { basename, dirname } from "node:path";
import {
  getLanguageFromPath,
  highlightCode,
  type ExtensionAPI,
  type KeybindingsManager,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { type Component } from "@earendil-works/pi-tui";

import type { BashGroup, BashMember } from "../../../shared/ui/bash-groups.js";
import {
  cleanInlineText,
  cleanTerminalText as clean,
  cleanTerminalTextIncremental,
  extractResultText,
  parseExploreOutput,
  resolveExploreCallStatus,
  wrapExpandedLines,
  type ExploreToolKind,
  type ParsedExploreOutput,
} from "../../../shared/ui/explore-output.js";
import { resolveKeyText, type HostKeybindingHints } from "../../../shared/ui/keybinding-hints.js";
import {
  countWrappedSingleLineFast,
  fitToWidth,
  normalizeOutputPad,
  normalizeWidth,
  padOutputLines,
  paintFittedBackground,
  paintForeground,
  resolveOutputPad,
  wrapSingleLineFast,
  wrapTextWithAnsiFast,
} from "../../../shared/ui/layout.js";
import type { ReadMember, ReadRow } from "../../../shared/ui/read-groups.js";
import { ResponsiveLinesComponent } from "../../../shared/ui/responsive-lines.js";
import { fileFailureStatus, toolStatusColor, type ToolStatus } from "../../../shared/ui/tool-status.js";
import type { DisplayDiffLine, SourceLineCount } from "../../../shared/ui/native-tools.js";
import {
  getEditSyntaxFingerprint,
  getHighlightGrammarEpoch,
  getThemeMemoToken,
} from "../../../shared/ui/syntax-palette.js";
import { CLAUDE_RGB, createThemeKeyMemo, fgRgb, getThemeFgPair, measureWidth } from "./claude-palette.js";

const EXPANDED_READ_LINES = 45;
const BASH_HEAD = 2;
const BASH_TAIL = 2;
const CONNECTOR = "  ⎿  ";
const CONT_INDENT = "     ";
const ANSI_DEFAULT_FOREGROUND = "\x1b[39m";
const ANSI_DIM = "\x1b[2m";
const ANSI_INTENSITY_RESET = "\x1b[22m";
const ANSI_BG_RESET = "\x1b[49m";
const ELLIPSIS_OPTS = { ellipsis: "…" } as const;
const ELLIPSIS_PAD_OPTS = { ellipsis: "…", pad: true } as const;
const EXIT_CODE_RE = /^Command exited with code (-?[1-9]\d*)$/u;
const TIMEOUT_RE = /^Command timed out after \d+(?:\.\d+)? seconds$/u;
const READ_OFFSET_FOOTER_RE = /^\[\d+ more lines in file\. Use offset=(\d+) to continue\.\]$/u;

/**
 * Classify a line:
 * - 2: pure printable ASCII (0x20..0x7e)
 * - 1: standalone single-cell printable characters (ASCII + verified non-combining UI symbols)
 * - 0: contains ANSI, control, wide, combining, or other characters requiring full measurement
 */
function classifyCleanText(line: string): 0 | 1 | 2 {
  const len = line.length;
  let kind: 1 | 2 = 2;
  for (let i = 0; i < len; i++) {
    const c = line.charCodeAt(i);
    if (c >= 0x20 && c <= 0x7e) continue;
    if (c < 0x20) return 0;
    if (
      c === 0x00b7 // ·
      || c === 0x2013 // –
      || c === 0x2014 // —
      || c === 0x2022 // •
      || c === 0x2026 // …
      || (c >= 0x2190 && c <= 0x2193) // ← ↑ → ↓
      || (c >= 0x2713 && c <= 0x2718) // ✓ ✔ ✕ ✖ ✗ ✘
    ) {
      kind = 1;
      continue;
    }
    return 0;
  }
  return kind;
}

function isSingleCellCleanText(line: string): boolean {
  return classifyCleanText(line) !== 0;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function claudeDot(theme: Theme, status: ToolStatus): string {
  if (status === "pending" || status === "running") {
    return fgRgb(CLAUDE_RGB.terracotta, "●", theme, "accent");
  }
  if (status === "completed") {
    return theme.fg("success", "●");
  }
  return theme.fg(toolStatusColor(status), "●");
}

export function claudeCallHeading(
  theme: Theme,
  status: ToolStatus,
  toolLabel: string,
  argText: string,
  width: number,
  suffix = "",
  resolvedThemeToken?: object | null,
): string {
  const dot = claudeDot(theme, status);
  const name = theme.bold(fgRgb(CLAUDE_RGB.brightWhite, toolLabel, theme, "text"));
  const themeToken = resolvedThemeToken === undefined ? getThemeMemoToken(theme) : (resolvedThemeToken ?? undefined);
  const dimPair = getThemeFgPair(theme, "dim", themeToken);
  const prefix = dimPair ? `${dot} ${name}${dimPair[0]}(${dimPair[1]}` : `${dot} ${name}${theme.fg("dim", "(")}`;
  const close = dimPair ? `${dimPair[0]})${dimPair[1]}${suffix}` : `${theme.fg("dim", ")")}${suffix}`;
  const closeW = suffix ? measureWidth(close) : 1;
  const prefixW = themeToken !== undefined && isSingleCellCleanText(toolLabel)
    ? 3 + toolLabel.length
    : measureWidth(prefix);
  const room = Math.max(4, width - prefixW - closeW);
  if (
    themeToken !== undefined
    && argText.length <= room
    && isSingleCellCleanText(argText)
  ) {
    const textPair = getThemeFgPair(theme, "text", themeToken);
    const paintedArg = textPair ? `${textPair[0]}${argText}${textPair[1]}` : theme.fg("text", argText);
    const combined = `${prefix}${paintedArg}${close}`;
    if (prefixW + argText.length + closeW <= width) {
      return combined;
    }
    return fitToWidth(combined, width, ELLIPSIS_OPTS);
  }
  return fitToWidth(
    `${prefix}${theme.fg("text", fitToWidth(argText, room, ELLIPSIS_OPTS))}${close}`,
    width,
    ELLIPSIS_OPTS,
  );
}

// ============================================================================
// Claude Code Read(path) / Read N files
// ============================================================================

function joinReadTextBlocks(content: ReadRow["content"]): string {
  if (!content || content.length === 0) return "";
  let first: string | undefined;
  let parts: string[] | undefined;
  for (let i = 0; i < content.length; i++) {
    const block = content[i]!;
    if (block.type !== "text") continue;
    const value = block.text ?? "";
    if (first === undefined) {
      first = value;
    } else {
      if (!parts) parts = [first];
      parts.push(value);
    }
  }
  return parts ? parts.join("\n") : (first ?? "");
}

interface ParsedReadBody {
  body: string;
  notice: string;
  explicitCount: number | undefined;
  failed: boolean;
  firstLine: string | undefined;
}

function parseReadBody(member: ReadRow): ParsedReadBody {
  const text = joinReadTextBlocks(member.content);
  if (member.status === "failed") {
    if (!text) return { body: "", notice: "", explicitCount: 0, failed: true, firstLine: undefined };
    const nl = text.indexOf("\n");
    return {
      body: "",
      notice: "",
      explicitCount: 0,
      failed: true,
      firstLine: nl === -1 ? text : text.slice(0, nl),
    };
  }
  let body = text;
  let notice = "";
  let explicitCount: number | undefined;
  const truncation = member.details?.truncation;
  if (truncation?.truncated) {
    if (truncation.firstLineExceedsLimit) {
      return { body: "", notice: text, explicitCount: 0, failed: false, firstLine: undefined };
    }
    if (typeof truncation.content === "string" && text.startsWith(`${truncation.content}\n\n[Showing lines `)) {
      body = truncation.content;
      notice = text.slice(truncation.content.length + 2);
      explicitCount = truncation.outputLines;
    }
  } else {
    const footer = text.lastIndexOf("\n\n[");
    if (member.limit !== undefined && footer >= 0) {
      const candidate = text.slice(footer + 2);
      const match = candidate.match(READ_OFFSET_FOOTER_RE);
      if (match && Number(match[1]) === (member.offset ?? 1) + member.limit) {
        body = text.slice(0, footer);
        notice = candidate;
        explicitCount = member.limit;
      }
    }
  }
  return { body, notice, explicitCount, failed: false, firstLine: undefined };
}

/** Count lines matching `body ? (lines = body.split("\n"), lines.at(-1) === "" && lines.pop(), lines.length) : 0`. */
function countBodyLines(body: string): number {
  const len = body.length;
  if (len === 0) return 0;
  const end = body.charCodeAt(len - 1) === 0x0a ? len - 1 : len;
  let count = 1;
  let pos = 0;
  while (pos < end) {
    const nl = body.indexOf("\n", pos);
    if (nl === -1 || nl >= end) break;
    count++;
    pos = nl + 1;
  }
  return count;
}

/** Extract at most `maxLines` lines from `body` without splitting the remainder of the file. */
function sliceBodyHeadLines(body: string, maxLines: number): string[] {
  const len = body.length;
  if (len === 0 || maxLines <= 0) return [];
  const end = body.charCodeAt(len - 1) === 0x0a ? len - 1 : len;
  const out: string[] = [];
  let pos = 0;
  while (out.length < maxLines) {
    const nl = body.indexOf("\n", pos);
    if (nl === -1 || nl >= end) {
      out.push(body.slice(pos, end));
      break;
    }
    out.push(body.slice(pos, nl));
    pos = nl + 1;
  }
  return out;
}

function readImageWarning(member: ReadRow): string {
  const raw = typeof member.details?.imageUnsupportedByModel === "string"
    ? clean(member.details.imageUnsupportedByModel).replace(/\n/gu, " ").trim()
    : "";
  return raw ? `[${raw} does not support images; it saw a placeholder instead]` : "";
}

const READ_THEME_TOKENS = ["accent", "success", "error", "warning", "text", "dim", "muted", "toolOutput"] as const;

const readThemeKey = createThemeKeyMemo("cr", (theme) => {
  let payload = `${theme.getColorMode()}\0${theme.bold("x")}`;
  for (let i = 0; i < READ_THEME_TOKENS.length; i++) {
    payload += `\0${theme.fg(READ_THEME_TOKENS[i]!, "x")}`;
  }
  return `${payload}\0${theme.getFgAnsi("toolDiffContext")}`;
});

interface CleanedReadHead {
  readonly cleaned: readonly string[];
  readonly isAscii: Uint8Array;
  readonly isSingleCell: Uint8Array;
}

interface CachedReadSource {
  readonly hasLines: boolean;
  readonly notice: string;
  readonly lineCount: number;
  first(): string | undefined;
  head(count: number): readonly string[];
  cleanedHead(count: number): CleanedReadHead;
}

interface ContentReadMemo {
  rawText: string;
  status: ReadRow["status"];
  offset: number | undefined;
  limit: number | undefined;
  details: ReadRow["details"];
  hasLines: boolean;
  notice: string;
  lineCount: number;
  firstLine: string | undefined;
  body: string;
  headLines?: string[];
  cleanedHead?: CleanedReadHead;
}

const readSourceByContent = new WeakMap<object, ContentReadMemo>();

function buildCleanedHead(rawLines: readonly string[]): CleanedReadHead {
  const len = rawLines.length;
  const cleaned = new Array<string>(len);
  const isAscii = new Uint8Array(len);
  const isSingleCell = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const c = clean(rawLines[i]!);
    cleaned[i] = c;
    if (isPrintableAscii(c)) {
      isAscii[i] = 1;
      isSingleCell[i] = 1;
    } else if (isSingleCellCleanText(c)) {
      isSingleCell[i] = 1;
    }
  }
  return { cleaned, isAscii, isSingleCell };
}

/** Every field read source parsing reads; the revision covers in-place record updates. */
function readSourceKey(row: ReadRow): string {
  const cache = row.cache;
  return `crs\0${cache.identity(row)}\0${row.revision}\0${row.status}\0${row.offset ?? ""}\0${row.limit ?? ""}\0${row.content ? cache.identity(row.content) : -1}\0${row.details ? cache.identity(row.details) : -1}`;
}

function cachedReadSource(row: ReadRow, sourceKey: string): CachedReadSource {
  const content = row.content;
  if (content && content.length === 1 && content[0]!.type === "text") {
    const rawText = content[0]!.text ?? "";
    let memo = readSourceByContent.get(content);
    if (
      memo === undefined
      || memo.rawText !== rawText
      || memo.status !== row.status
      || memo.offset !== row.offset
      || memo.limit !== row.limit
      || memo.details !== row.details
    ) {
      const p = parseReadBody(row);
      const hasLines = !p.failed && p.body.length > 0;
      const lineCount = p.failed ? 0 : (p.explicitCount ?? (hasLines ? countBodyLines(p.body) : 0));
      memo = {
        rawText,
        status: row.status,
        offset: row.offset,
        limit: row.limit,
        details: row.details,
        hasLines,
        notice: p.notice,
        lineCount,
        firstLine: p.firstLine,
        body: p.body,
      };
      readSourceByContent.set(content, memo);
    }
    const resolved = memo;
    const ensureHead = (): string[] => (resolved.headLines ??= sliceBodyHeadLines(resolved.body, EXPANDED_READ_LINES));
    return {
      hasLines: resolved.hasLines,
      notice: resolved.notice,
      lineCount: resolved.lineCount,
      first: () => resolved.firstLine,
      head: (count: number) => {
        if (!resolved.hasLines || count <= 0) return [];
        const limit = Math.min(count, EXPANDED_READ_LINES);
        const h = ensureHead();
        return h.length <= limit ? h : h.slice(0, limit);
      },
      cleanedHead: (count: number) => {
        if (!resolved.hasLines || count <= 0) return EMPTY_CLEANED_HEAD;
        const limit = Math.min(count, EXPANDED_READ_LINES);
        const full = (resolved.cleanedHead ??= buildCleanedHead(ensureHead()));
        if (full.cleaned.length <= limit) return full;
        return {
          cleaned: full.cleaned.slice(0, limit),
          isAscii: full.isAscii.subarray(0, limit),
          isSingleCell: full.isSingleCell.subarray(0, limit),
        };
      },
    };
  }

  let parsed: ParsedReadBody | undefined;
  const getParsed = (): ParsedReadBody => (parsed ??= parseReadBody(row));

  // Metadata entry is tiny: [notice, lineCount, hasLines("1"|"0"), optional failed firstLine].
  const meta = row.cache.lines(`${sourceKey}\0meta`, () => {
    const p = getParsed();
    if (p.failed) {
      return p.firstLine !== undefined ? ["", "0", "0", p.firstLine] : ["", "0", "0"];
    }
    const hasLines = p.body.length > 0;
    const lineCount = p.explicitCount ?? (hasLines ? countBodyLines(p.body) : 0);
    return [p.notice, String(lineCount), hasLines ? "1" : "0"];
  });

  const hasLines = meta[2] === "1";
  const getHead = (count: number): string[] => {
    if (!hasLines || count <= 0) return [];
    const limit = Math.min(count, EXPANDED_READ_LINES);
    const cachedHead = row.cache.lines(`${sourceKey}\0head`, () => sliceBodyHeadLines(getParsed().body, EXPANDED_READ_LINES));
    return cachedHead.length <= limit ? cachedHead : cachedHead.slice(0, limit);
  };
  return {
    hasLines,
    notice: meta[0] ?? "",
    lineCount: Number(meta[1] ?? 0),
    first: () => meta[3],
    head: getHead,
    cleanedHead: (count: number) => {
      const h = getHead(count);
      return h.length === 0 ? EMPTY_CLEANED_HEAD : buildCleanedHead(h);
    },
  };
}

const EMPTY_CLEANED_HEAD: CleanedReadHead = {
  cleaned: [],
  isAscii: new Uint8Array(0),
  isSingleCell: new Uint8Array(0),
};

const EMPTY_READ_SOURCE: CachedReadSource = {
  hasLines: false,
  notice: "",
  lineCount: 0,
  first: () => undefined,
  head: () => [],
  cleanedHead: () => EMPTY_CLEANED_HEAD,
};

// Bounded cross-call highlight cache keyed by (syntaxFingerprint, language, sanitizedLine).
// Survives resizes, dark<->light theme toggles, and ephemeral nested codemode ReadRow objects
// while automatically invalidating on any syntax token or lazy grammar epoch change.
const MAX_HL_THEME_BUCKETS = 6;
const MAX_HL_LINES_PER_BUCKET = 4096;

interface HighlightLineEntry {
  readonly hl: string;
  fg: string;
  painted: string;
}

interface HighlightThemeBucket {
  readonly byLang: Map<string, Map<string, HighlightLineEntry>>;
  totalLines: number;
}

const highlightLineBuckets = new Map<string, HighlightThemeBucket>();

function getHighlightThemeBucket(syntaxFingerprint: string): HighlightThemeBucket {
  let bucket = highlightLineBuckets.get(syntaxFingerprint);
  if (bucket !== undefined) {
    if (highlightLineBuckets.size > 1) {
      highlightLineBuckets.delete(syntaxFingerprint);
      highlightLineBuckets.set(syntaxFingerprint, bucket);
    }
    return bucket;
  }
  if (highlightLineBuckets.size >= MAX_HL_THEME_BUCKETS) {
    const oldest = highlightLineBuckets.keys().next().value;
    if (oldest !== undefined) highlightLineBuckets.delete(oldest);
  }
  bucket = { byLang: new Map(), totalLines: 0 };
  highlightLineBuckets.set(syntaxFingerprint, bucket);
  return bucket;
}

function getOrComputeHighlightedLine(
  bucket: HighlightThemeBucket,
  langMap: Map<string, HighlightLineEntry>,
  sanitized: string,
  language: string,
  contextAnsi: string,
  maxChars: number,
): HighlightLineEntry {
  let entry = langMap.get(sanitized);
  if (entry !== undefined) {
    if (entry.fg !== contextAnsi) {
      entry.fg = contextAnsi;
      entry.painted = paintForeground(entry.hl, contextAnsi);
    }
    return entry;
  }
  const source = sanitized.length > maxChars ? sanitized.slice(0, maxChars) : sanitized;
  const hl = highlightCode(source, language)[0] ?? sanitized;
  const painted = paintForeground(hl, contextAnsi);
  entry = { hl, fg: contextAnsi, painted };
  if (bucket.totalLines >= MAX_HL_LINES_PER_BUCKET) {
    bucket.byLang.clear();
    bucket.totalLines = 0;
    langMap = new Map();
    bucket.byLang.set(language, langMap);
  }
  langMap.set(sanitized, entry);
  bucket.totalLines++;
  return entry;
}

function cachedReadLayout(row: ReadRow, key: string, compute: () => string[]): string[] {
  const cache = row.cache;
  return cache.linesForRevision
    ? cache.linesForRevision(`claude-read\0${cache.identity(row)}`, row.revision, key, compute)
    : cache.lines(key, compute);
}

function cleanSingleLinePath(rawPath: string): string {
  const cleaned = clean(rawPath);
  return cleaned.includes("\n") ? cleaned.replace(/\n/gu, " ") : cleaned;
}

function renderSingleRead(
  row: ReadRow,
  sourceKey: string,
  expanded: boolean,
  theme: Theme,
  safeWidth: number,
  hint: string,
  syntaxFingerprint: string,
  themeToken: object | undefined,
): string[] {
  const path = cleanSingleLinePath(row.path);
  const pending = row.status === "pending" || row.status === "running";
  const failed = row.status === "failed";
  const status: ToolStatus = failed ? fileFailureStatus(row.content) : row.status;
  const image = row.content?.some(b => b.type === "image");
  const source = pending ? EMPTY_READ_SOURCE : cachedReadSource(row, sourceKey);
  const { notice, lineCount } = source;
  const out: string[] = [claudeCallHeading(theme, status, "Read", path || "(unknown)", safeWidth, "", themeToken ?? null)];
  const dimPair = getThemeFgPair(theme, "dim", themeToken);
  const dimConnector = dimPair ? `${dimPair[0]}${CONNECTOR}${dimPair[1]}` : theme.fg("dim", CONNECTOR);

  if (pending) {
    const readingText = dimPair ? `${dimConnector}${dimPair[0]}Reading…${dimPair[1]}` : `${dimConnector}${theme.fg("dim", "Reading…")}`;
    out.push(dimPair && safeWidth >= 13 ? readingText : fitToWidth(readingText, safeWidth));
    return out;
  }
  if (failed) {
    const err = clean(source.first() ?? "Read failed");
    const errText = `${dimConnector}${theme.fg(toolStatusColor(status), err)}`;
    out.push(dimPair && 5 + err.length <= safeWidth && isSingleCellCleanText(err) ? errText : fitToWidth(errText, safeWidth, ELLIPSIS_OPTS));
    return out;
  }
  let summary = image ? "Image loaded" : `Read ${plural(lineCount, "line", "lines")}`;
  if (!image && lineCount > 0 && (row.offset !== undefined || row.limit !== undefined)) {
    summary = `L${row.offset ?? 1}–${(row.offset ?? 1) + lineCount - 1} · ${summary}`;
  }
  if (row.details?.truncation?.truncated) summary += " · truncated";
  const showHint = !expanded && !image && hint.length > 0;
  const summaryLine = `${dimConnector}${theme.fg("muted", summary)}${showHint ? hint : ""}`;
  if (dimPair && !showHint && 5 + summary.length <= safeWidth) {
    out.push(summaryLine);
  } else {
    out.push(fitToWidth(summaryLine, safeWidth));
  }

  if (expanded && source.hasLines) {
    const head = source.cleanedHead(EXPANDED_READ_LINES);
    const cleanedLines = head.cleaned;
    const isAscii = head.isAscii;
    const shownLen = cleanedLines.length;
    const startOffset = row.offset ?? 1;
    const numW = String(startOffset + shownLen - 1).length;
    const prefixW = 7 + numW;
    const language = getLanguageFromPath(path);
    const contextAnsi = theme.getFgAnsi("toolDiffContext");
    const dimOpen = dimPair ? `${CONT_INDENT}${dimPair[0]}` : "";
    const dimClose = dimPair ? `  ${dimPair[1]}` : "";

    if (language) {
      const bucket = getHighlightThemeBucket(syntaxFingerprint);
      let langMap = bucket.byLang.get(language);
      if (langMap === undefined) {
        langMap = new Map();
        bucket.byLang.set(language, langMap);
      }
      for (let idx = 0; idx < shownLen; idx++) {
        const sanitized = cleanedLines[idx]!;
        let entry = langMap.get(sanitized);
        if (entry === undefined) {
          entry = getOrComputeHighlightedLine(bucket, langMap, sanitized, language, contextAnsi, 1024);
          // Re-fetch langMap in case eviction cleared bucket.byLang.
          langMap = bucket.byLang.get(language)!;
        } else if (entry.fg !== contextAnsi) {
          entry.fg = contextAnsi;
          entry.painted = paintForeground(entry.hl, contextAnsi);
        }
        const num = String(startOffset + idx).padStart(numW);
        const lineStr = dimPair
          ? `${dimOpen}${num}${dimClose}${entry.painted}`
          : `${CONT_INDENT}${theme.fg("dim", `${num}  `)}${entry.painted}`;
        if (dimPair && isAscii[idx] === 1 && sanitized.length <= 1024 && prefixW + sanitized.length <= safeWidth) {
          out.push(lineStr);
        } else {
          out.push(fitToWidth(lineStr, safeWidth, ELLIPSIS_OPTS));
        }
      }
    } else {
      for (let idx = 0; idx < shownLen; idx++) {
        const sanitized = cleanedLines[idx]!;
        const painted = paintForeground(sanitized, contextAnsi);
        const num = String(startOffset + idx).padStart(numW);
        const lineStr = dimPair
          ? `${dimOpen}${num}${dimClose}${painted}`
          : `${CONT_INDENT}${theme.fg("dim", `${num}  `)}${painted}`;
        if (dimPair && isAscii[idx] === 1 && prefixW + sanitized.length <= safeWidth) {
          out.push(lineStr);
        } else {
          out.push(fitToWidth(lineStr, safeWidth, ELLIPSIS_OPTS));
        }
      }
    }
    if (lineCount > shownLen) {
      const moreText = `… +${lineCount - shownLen} lines`;
      const moreLine = dimPair ? `${CONT_INDENT}${dimPair[0]}${moreText}${dimPair[1]}` : `${CONT_INDENT}${theme.fg("dim", moreText)}`;
      out.push(dimPair && 5 + moreText.length <= safeWidth ? moreLine : fitToWidth(moreLine, safeWidth));
    }
  }
  if (notice && (expanded || row.details?.truncation?.firstLineExceedsLimit)) {
    const contentWidth = Math.max(1, safeWidth - CONT_INDENT.length);
    for (const wrapped of wrapTextWithAnsiFast(clean(notice), contentWidth)) {
      out.push(fitToWidth(`${CONT_INDENT}${theme.fg("dim", wrapped)}`, safeWidth, ELLIPSIS_OPTS));
    }
  }
  const imageWarning = readImageWarning(row);
  if (imageWarning) {
    const contentWidth = Math.max(1, safeWidth - CONT_INDENT.length);
    for (const wrapped of wrapTextWithAnsiFast(imageWarning, contentWidth)) {
      out.push(fitToWidth(`${CONT_INDENT}${theme.fg("warning", wrapped)}`, safeWidth));
    }
  }
  return out;
}

function renderGroupedRead(
  row: ReadRow,
  sourceKey: string,
  first: boolean,
  expanded: boolean,
  theme: Theme,
  safeWidth: number,
  themeToken: object | undefined,
): string[] {
  const out: string[] = [];
  const path = cleanSingleLinePath(row.path);
  const rawDir = dirname(path);
  const dir = rawDir === "." ? "" : `${rawDir}/`;
  const file = basename(path) || "(unknown)";
  const pending = row.status === "pending" || row.status === "running";
  const failed = row.status === "failed";
  const status: ToolStatus = failed ? fileFailureStatus(row.content) : row.status;
  const image = row.content?.some(b => b.type === "image");
  const source = pending ? EMPTY_READ_SOURCE : cachedReadSource(row, sourceKey);
  const { notice, lineCount } = source;
  const lead = first ? CONNECTOR : CONT_INDENT;
  const dimPair = getThemeFgPair(theme, "dim", themeToken);
  const textPair = getThemeFgPair(theme, "text", themeToken);
  const metaText = pending
    ? " · reading…"
    : failed
      ? " · failed"
      : image
        ? " · image loaded"
        : ` · ${plural(lineCount, "line", "lines")}`;
  const meta = failed
    ? theme.fg(toolStatusColor(status), metaText)
    : dimPair
      ? `${dimPair[0]}${metaText}${dimPair[1]}`
      : theme.fg("dim", metaText);
  const headingRow = dimPair && textPair
    ? `${dimPair[0]}${lead}${dimPair[1]}${dimPair[0]}${dir}${dimPair[1]}${textPair[0]}${file}${textPair[1]}${meta}`
    : `${theme.fg("dim", lead)}${theme.fg("dim", dir)}${theme.fg("text", file)}${meta}`;
  if (
    dimPair
    && textPair
    && 5 + dir.length + file.length + metaText.length <= safeWidth
    && isSingleCellCleanText(dir)
    && isSingleCellCleanText(file)
  ) {
    out.push(headingRow);
  } else {
    out.push(fitToWidth(headingRow, safeWidth, ELLIPSIS_OPTS));
  }

  if (failed) {
    const err = clean(source.first() ?? "Read failed");
    const errLine = `${CONT_INDENT}  ${theme.fg(toolStatusColor(status), err)}`;
    out.push(dimPair && 7 + err.length <= safeWidth && isSingleCellCleanText(err) ? errLine : fitToWidth(errLine, safeWidth, ELLIPSIS_OPTS));
  } else if (expanded && !pending && source.hasLines) {
    const head = source.cleanedHead(12);
    const cleanedLines = head.cleaned;
    const isSingleCell = head.isSingleCell;
    const shownLen = cleanedLines.length;
    const startOffset = row.offset ?? 1;
    const numW = String(startOffset + shownLen - 1).length;
    const prefixW = 9 + numW;
    const toolOutPair = getThemeFgPair(theme, "toolOutput", themeToken);
    const dimOpen = dimPair ? `${CONT_INDENT}  ${dimPair[0]}` : "";
    const dimClose = dimPair ? `  ${dimPair[1]}` : "";
    for (let i = 0; i < shownLen; i++) {
      const cleaned = cleanedLines[i]!;
      const num = String(startOffset + i).padStart(numW);
      const lineStr = dimPair && toolOutPair
        ? `${dimOpen}${num}${dimClose}${toolOutPair[0]}${cleaned}${toolOutPair[1]}`
        : `${CONT_INDENT}  ${theme.fg("dim", `${num}  `)}${theme.fg("toolOutput", cleaned)}`;
      if (dimPair && toolOutPair && isSingleCell[i] === 1 && prefixW + cleaned.length <= safeWidth) {
        out.push(lineStr);
      } else {
        out.push(fitToWidth(lineStr, safeWidth, ELLIPSIS_OPTS));
      }
    }
    if (lineCount > shownLen) {
      const moreText = `… +${lineCount - shownLen} lines`;
      const moreLine = dimPair ? `${CONT_INDENT}  ${dimPair[0]}${moreText}${dimPair[1]}` : `${CONT_INDENT}  ${theme.fg("dim", moreText)}`;
      out.push(dimPair && 7 + moreText.length <= safeWidth ? moreLine : fitToWidth(moreLine, safeWidth));
    }
  }
  if (!pending && !failed && notice && (expanded || row.details?.truncation?.firstLineExceedsLimit)) {
    const contentWidth = Math.max(1, safeWidth - CONT_INDENT.length - 2);
    for (const wrapped of wrapTextWithAnsiFast(clean(notice), contentWidth)) {
      out.push(fitToWidth(`${CONT_INDENT}  ${theme.fg("dim", wrapped)}`, safeWidth, ELLIPSIS_OPTS));
    }
  }
  const imageWarning = !pending && !failed ? readImageWarning(row) : "";
  if (imageWarning) {
    const contentWidth = Math.max(1, safeWidth - CONT_INDENT.length - 2);
    for (const wrapped of wrapTextWithAnsiFast(imageWarning, contentWidth)) {
      out.push(fitToWidth(`${CONT_INDENT}  ${theme.fg("warning", wrapped)}`, safeWidth));
    }
  }
  return out;
}

interface ReadMemberSnapshot {
  readonly row: ReadMember;
  readonly cache: ReadMember["cache"];
  readonly revision: number;
  readonly status: ReadRow["status"];
  readonly path: string;
  readonly offset: number | undefined;
  readonly limit: number | undefined;
  readonly content: ReadRow["content"];
  readonly details: ReadRow["details"];
}

interface CachedReadGroupFrame {
  width: number;
  expanded: boolean;
  expandKeys: string;
  themeToken: object;
  grammarEpoch: string;
  memberCount: number;
  singleRow?: ReadMember;
  singleCache?: ReadMember["cache"];
  singleRevision: number;
  singleStatus?: ReadRow["status"];
  singlePath?: string;
  singleOffset: number | undefined;
  singleLimit: number | undefined;
  singleContent: ReadRow["content"];
  singleDetails: ReadRow["details"];
  snapshots?: ReadMemberSnapshot[];
  lines: string[];
}

const readGroupFrameCache = new WeakMap<ReadMember["group"], CachedReadGroupFrame>();

export function renderClaudeReadGroup(
  member: ReadMember,
  expanded: boolean,
  theme: Theme,
  availableWidth: number,
  expandKeys = "ctrl+o",
): string[] {
  const safeWidth = normalizeWidth(availableWidth);
  if (!safeWidth || member.group.members[0] !== member) return [];
  const members = member.group.members;
  const memberCount = members.length;
  const themeToken = getThemeMemoToken(theme);
  const grammarEpoch = expanded && memberCount === 1 ? getHighlightGrammarEpoch(theme) : "";

  if (themeToken !== undefined) {
    const cached = readGroupFrameCache.get(member.group);
    if (
      cached !== undefined
      && cached.width === safeWidth
      && cached.expanded === expanded
      && cached.expandKeys === expandKeys
      && cached.themeToken === themeToken
      && cached.grammarEpoch === grammarEpoch
      && cached.memberCount === memberCount
    ) {
      if (memberCount === 1) {
        const row = members[0]!;
        if (
          cached.singleRow === row
          && cached.singleCache === row.cache
          && row.cache.active
          && cached.singleRevision === row.revision
          && cached.singleStatus === row.status
          && cached.singlePath === row.path
          && cached.singleOffset === row.offset
          && cached.singleLimit === row.limit
          && cached.singleContent === row.content
          && cached.singleDetails === row.details
        ) {
          return cached.lines.slice();
        }
      } else if (cached.snapshots !== undefined) {
        let match = true;
        for (let i = 0; i < memberCount; i++) {
          const row = members[i]!;
          const snap = cached.snapshots[i]!;
          if (
            snap.row !== row
            || snap.cache !== row.cache
            || !row.cache.active
            || snap.revision !== row.revision
            || snap.status !== row.status
            || snap.path !== row.path
            || snap.offset !== row.offset
            || snap.limit !== row.limit
            || snap.content !== row.content
            || snap.details !== row.details
          ) {
            match = false;
            break;
          }
        }
        if (match) return cached.lines.slice();
      }
    }
  }

  const themeKey = readThemeKey(theme);

  if (memberCount === 1) {
    const row = members[0]!;
    const sourceKey = readSourceKey(row);
    // Highlighting only happens in the expanded single-file view.
    const syntaxFingerprint = expanded ? getEditSyntaxFingerprint(theme) : "";
    const key = `crs1\0${sourceKey}\0${row.path}\0${expanded ? 1 : 0}\0${safeWidth}\0${expandKeys}\0${themeKey}\0${syntaxFingerprint}`;
    const lines = cachedReadLayout(row, key, () => {
      const hint = expandKeys ? theme.fg("dim", ` (${expandKeys} to expand)`) : "";
      return renderSingleRead(row, sourceKey, expanded, theme, safeWidth, hint, syntaxFingerprint, themeToken);
    });
    if (themeToken !== undefined && row.cache.active) {
      readGroupFrameCache.set(member.group, {
        width: safeWidth,
        expanded,
        expandKeys,
        themeToken,
        grammarEpoch,
        memberCount: 1,
        singleRow: row,
        singleCache: row.cache,
        singleRevision: row.revision,
        singleStatus: row.status,
        singlePath: row.path,
        singleOffset: row.offset,
        singleLimit: row.limit,
        singleContent: row.content,
        singleDetails: row.details,
        lines,
      });
    }
    return lines.slice();
  }

  const hint = expandKeys ? theme.fg("dim", ` (${expandKeys} to expand)`) : "";
  const anyRunning = members.some(m => m.status === "pending" || m.status === "running");
  const anyFailed = members.some(m => m.status === "failed");
  const groupStatus: ToolStatus = anyRunning ? "running" : anyFailed ? "failed" : "completed";
  const verb = anyRunning ? "Reading" : "Read";
  const heading = fitToWidth(
    `${claudeDot(theme, groupStatus)} ${theme.bold(fgRgb(CLAUDE_RGB.brightWhite, `${verb} ${plural(memberCount, "file", "files")}`, theme, "text"))}${expanded || anyRunning ? "" : hint}`,
    safeWidth,
  );
  const out = [heading];

  let allActive = themeToken !== undefined;
  const snapshots: ReadMemberSnapshot[] | undefined = allActive ? new Array<ReadMemberSnapshot>(memberCount) : undefined;
  for (let index = 0; index < memberCount; index++) {
    const row = members[index]!;
    const sourceKey = readSourceKey(row);
    const first = index === 0;
    const key = `crg\0${sourceKey}\0${row.path}\0${first ? 1 : 0}\0${expanded ? 1 : 0}\0${safeWidth}\0${themeKey}`;
    const lines = cachedReadLayout(row, key, () => renderGroupedRead(row, sourceKey, first, expanded, theme, safeWidth, themeToken));
    for (let j = 0; j < lines.length; j++) {
      out.push(lines[j]!);
    }
    if (allActive) {
      if (!row.cache.active) {
        allActive = false;
      } else {
        snapshots![index] = {
          row,
          cache: row.cache,
          revision: row.revision,
          status: row.status,
          path: row.path,
          offset: row.offset,
          limit: row.limit,
          content: row.content,
          details: row.details,
        };
      }
    }
  }

  if (allActive && themeToken !== undefined) {
    readGroupFrameCache.set(member.group, {
      width: safeWidth,
      expanded,
      expandKeys,
      themeToken,
      grammarEpoch: "",
      memberCount,
      singleRevision: 0,
      singleOffset: undefined,
      singleLimit: undefined,
      singleContent: undefined,
      singleDetails: undefined,
      snapshots,
      lines: out.slice(),
    });
  }

  return out;
}

// ============================================================================
// Claude Code Bash(command)
// ============================================================================

function isBlankLine(line: string): boolean {
  const len = line.length;
  if (len === 0) return true;
  const first = line.charCodeAt(0);
  if (first > 0x20 && first < 0x7f) return false;
  return line.trim().length === 0;
}

function leadingWhitespaceCount(line: string): number {
  const first = line.charCodeAt(0);
  if (first > 0x20 && first < 0x7f) return 0;
  return line.length - line.trimStart().length;
}

/** Combine trimBlankEdges + collapseBlankRuns + dedent in a single pass with minimal allocations. */
function normalizeBashBody(lines: readonly string[], bodyEnd: number): string[] {
  let first = 0;
  let last = bodyEnd;
  while (first < last && isBlankLine(lines[first]!)) first++;
  while (last > first && isBlankLine(lines[last - 1]!)) last--;
  if (first >= last) return [];

  const collapsed: string[] = [];
  let shared = Infinity;
  let prevNonBlank = false;
  for (let i = first; i < last; i++) {
    const line = lines[i]!;
    const blank = isBlankLine(line);
    if (!blank) {
      collapsed.push(line);
      if (shared > 0) {
        const indent = leadingWhitespaceCount(line);
        if (indent < shared) shared = indent;
      }
      prevNonBlank = true;
    } else if (prevNonBlank) {
      collapsed.push(line);
      prevNonBlank = false;
    }
  }

  if (shared > 0 && Number.isFinite(shared)) {
    for (let i = 0; i < collapsed.length; i++) {
      collapsed[i] = collapsed[i]!.slice(shared);
    }
  }
  return collapsed;
}

export interface AnalyzedClaudeBash {
  body: string[];
  errorLine?: { text: string; color: "error" | "warning" };
  warning?: string;
}

interface InternalAnalyzedClaudeBash {
  body: readonly string[];
  bodyKinds?: readonly number[];
  errorLine?: { text: string; color: "error" | "warning" };
  warning?: string;
  stableVersion: number;
  stablePrefixLen: number;
}

interface BashAnalysisCache {
  rawPrefix: string;
  prefixLines?: string[];
  hasAnyLines: boolean;
  tailLine: string;
  normConsumed: number;
  normCollapsed: string[];
  normPrevNonBlank: boolean;
  normMinIndent: number;
  normDedented: string[];
  normLineKinds: number[];
  normDedentedIndent: number;
  stableVersion: number;
  outputRevision: number;
  contentRef: BashMember["content"];
  singleText: string | undefined;
  detailsRef: BashMember["details"];
  status: BashMember["status"];
  result?: InternalAnalyzedClaudeBash;
}

const bashAnalysisByMember = new WeakMap<BashMember, BashAnalysisCache>();

interface BashRenderAuxCache {
  collapsedWidth: number;
  collapsedStableVersion: number;
  collapsedBodyCount: number;
  collapsedTotalRows: number;
  collapsedCounts: Map<string, number>;
  expandedWidth: number;
  expandedThemeKey: string;
  expandedStableVersion: number;
  expandedBodyCount: number;
  expandedPrefixRows: string[];
  expandedRows: Map<string, string | string[]>;
  slotCacheRef?: BashMember["cache"];
  memberId: number;
  slotKey: string;
}

const MAX_BASH_AUX_CACHE_ENTRIES = 2048;
const bashRenderAuxByMember = new WeakMap<BashMember, BashRenderAuxCache>();

function getBashRenderAuxCache(member: BashMember): BashRenderAuxCache {
  let aux = bashRenderAuxByMember.get(member);
  if (aux === undefined) {
    aux = {
      collapsedWidth: -1,
      collapsedStableVersion: -1,
      collapsedBodyCount: 0,
      collapsedTotalRows: 0,
      collapsedCounts: new Map(),
      expandedWidth: -1,
      expandedThemeKey: "",
      expandedStableVersion: -1,
      expandedBodyCount: 0,
      expandedPrefixRows: [],
      expandedRows: new Map(),
      slotCacheRef: undefined,
      memberId: -1,
      slotKey: "",
    };
    bashRenderAuxByMember.set(member, aux);
  }
  return aux;
}

function resetBashNormState(state: BashAnalysisCache): void {
  state.normConsumed = 0;
  state.normCollapsed = [];
  state.normPrevNonBlank = false;
  state.normMinIndent = Infinity;
  state.normDedented = [];
  state.normLineKinds = [];
  state.normDedentedIndent = Infinity;
  state.stableVersion++;
}

/** Update incremental cleaned lines on `state` for growing single-block streams, or return multi-block lines. */
function updateCleanedBashLines(
  member: BashMember,
  state: BashAnalysisCache,
): { singleBlock: boolean; lines?: string[]; singleText: string | undefined } {
  const content = member.content;
  if (!content || content.length === 0) {
    state.rawPrefix = "";
    state.prefixLines = undefined;
    state.hasAnyLines = false;
    state.tailLine = "";
    resetBashNormState(state);
    return { singleBlock: false, lines: [], singleText: undefined };
  }

  // Common single-text-block fast path with incremental prefix cleaning & line accumulation.
  if (content.length === 1 && content[0]!.type === "text") {
    const rawText = content[0]!.text ?? "";
    if (rawText.length === 0) {
      state.rawPrefix = "";
      state.prefixLines = undefined;
      state.hasAnyLines = false;
      state.tailLine = "";
      resetBashNormState(state);
      return { singleBlock: true, singleText: rawText };
    }
    const prevRawPrefix = state.rawPrefix;
    const prevPrefixLines = state.prefixLines;
    if (
      prevRawPrefix.length > 0
      && prevPrefixLines !== undefined
      && rawText.length >= prevRawPrefix.length
      && rawText.startsWith(prevRawPrefix)
    ) {
      const suffix = rawText.slice(prevRawPrefix.length);
      const { cleaned: cleanedSuffix, cache: suffixCache } = cleanTerminalTextIncremental(suffix);
      let tail: string;
      if (suffixCache.rawPrefix.length > 0 && suffixCache.cleanedPrefix.length > 0) {
        state.rawPrefix = rawText.slice(0, prevRawPrefix.length + suffixCache.rawPrefix.length);
        const committed = suffixCache.cleanedPrefix.slice(0, -1).split("\n");
        for (let i = 0; i < committed.length; i++) {
          prevPrefixLines.push(committed[i]!);
        }
        tail = cleanedSuffix.slice(suffixCache.cleanedPrefix.length);
      } else {
        tail = cleanedSuffix;
      }
      if (tail.includes("\n")) {
        const tailLines = tail.split("\n");
        const lines = new Array<string>(prevPrefixLines.length + tailLines.length);
        for (let i = 0; i < prevPrefixLines.length; i++) lines[i] = prevPrefixLines[i]!;
        for (let i = 0; i < tailLines.length; i++) lines[prevPrefixLines.length + i] = tailLines[i]!;
        state.hasAnyLines = true;
        state.tailLine = "";
        return { singleBlock: false, lines, singleText: rawText };
      }
      state.tailLine = tail;
      state.hasAnyLines = true;
      return { singleBlock: true, singleText: rawText };
    }

    resetBashNormState(state);
    const { cleaned, cache } = cleanTerminalTextIncremental(rawText);
    state.rawPrefix = cache.rawPrefix;
    if (cleaned.length === 0) {
      state.prefixLines = undefined;
      state.hasAnyLines = false;
      state.tailLine = "";
      return { singleBlock: true, singleText: rawText };
    }
    if (cache.cleanedPrefix.length > 0) {
      const prefixLines = cache.cleanedPrefix.slice(0, -1).split("\n");
      const tail = cleaned.slice(cache.cleanedPrefix.length);
      state.prefixLines = prefixLines;
      if (tail.includes("\n")) {
        const tailLines = tail.split("\n");
        const lines = new Array<string>(prefixLines.length + tailLines.length);
        for (let i = 0; i < prefixLines.length; i++) lines[i] = prefixLines[i]!;
        for (let i = 0; i < tailLines.length; i++) lines[prefixLines.length + i] = tailLines[i]!;
        state.hasAnyLines = true;
        state.tailLine = "";
        return { singleBlock: false, lines, singleText: rawText };
      }
      state.tailLine = tail;
      state.hasAnyLines = true;
      return { singleBlock: true, singleText: rawText };
    }
    if (cleaned.includes("\n")) {
      state.prefixLines = undefined;
      state.hasAnyLines = false;
      state.tailLine = "";
      return { singleBlock: false, lines: cleaned.split("\n"), singleText: rawText };
    }
    state.prefixLines = [];
    state.tailLine = cleaned;
    state.hasAnyLines = true;
    return { singleBlock: true, singleText: rawText };
  }

  // Multi-block content fallback.
  state.rawPrefix = "";
  state.prefixLines = undefined;
  state.hasAnyLines = false;
  state.tailLine = "";
  resetBashNormState(state);
  let first: string | undefined;
  let parts: string[] | undefined;
  for (let i = 0; i < content.length; i++) {
    const block = content[i]!;
    if (block.type !== "text") continue;
    const cleanedBlock = clean(block.text ?? "");
    if (first === undefined) {
      first = cleanedBlock;
    } else {
      if (!parts) parts = [first];
      parts.push(cleanedBlock);
    }
  }
  const raw = parts ? parts.join("\n") : (first ?? "");
  return { singleBlock: false, lines: raw ? raw.split("\n") : [], singleText: undefined };
}

function analyzeClaudeBashInternal(member: BashMember): InternalAnalyzedClaudeBash {
  let state = bashAnalysisByMember.get(member);
  const content = member.content;
  const currentSingleText = content && content.length === 1 && content[0]!.type === "text"
    ? (content[0]!.text ?? "")
    : undefined;

  if (
    state !== undefined
    && state.result !== undefined
    && state.outputRevision === member.outputRevision
    && state.contentRef === content
    && state.singleText === currentSingleText
    && state.detailsRef === member.details
    && state.status === member.status
  ) {
    return state.result;
  }

  if (state === undefined) {
    state = {
      rawPrefix: "",
      hasAnyLines: false,
      tailLine: "",
      normConsumed: 0,
      normCollapsed: [],
      normPrevNonBlank: false,
      normMinIndent: Infinity,
      normDedented: [],
      normLineKinds: [],
      normDedentedIndent: Infinity,
      stableVersion: 0,
      outputRevision: -1,
      contentRef: undefined,
      singleText: undefined,
      detailsRef: undefined,
      status: member.status,
    };
    bashAnalysisByMember.set(member, state);
  }

  const { singleBlock, lines: multiLines, singleText } = updateCleanedBashLines(member, state);

  let warning: string | undefined;
  const details = member.details as { fullOutputPath?: string; fullOutputError?: string; truncation?: { truncated?: boolean } } | undefined;
  if (typeof details?.fullOutputPath === "string" && details.fullOutputPath.trim()) {
    warning = `Truncated capture · ${clean(details.fullOutputPath).trim()}`;
  } else if (typeof details?.fullOutputError === "string" && details.fullOutputError.trim()) {
    warning = `Truncated capture · Could not save the full output: ${clean(details.fullOutputError).trim()}`;
  } else if (details?.truncation?.truncated) {
    warning = "Truncated capture · full output unavailable";
  }

  // Fast incremental normalization path for non-failed, non-truncated single-block streams.
  if (singleBlock && member.status !== "failed" && warning === undefined) {
    if (!state.hasAnyLines) {
      const result: InternalAnalyzedClaudeBash = {
        body: [],
        errorLine: undefined,
        warning: undefined,
        stableVersion: state.stableVersion,
        stablePrefixLen: 0,
      };
      state.outputRevision = member.outputRevision;
      state.contentRef = content;
      state.singleText = singleText;
      state.detailsRef = member.details;
      state.status = member.status;
      state.result = result;
      return result;
    }

    const prefixLines = state.prefixLines ?? [];
    const tailLine = state.tailLine;
    if (member.status === "completed" && prefixLines.length === 0 && tailLine === "(no output)") {
      const result: InternalAnalyzedClaudeBash = {
        body: [],
        errorLine: undefined,
        warning: undefined,
        stableVersion: state.stableVersion,
        stablePrefixLen: 0,
      };
      state.outputRevision = member.outputRevision;
      state.contentRef = content;
      state.singleText = singleText;
      state.detailsRef = member.details;
      state.status = member.status;
      state.result = result;
      return result;
    }

    const normCollapsed = state.normCollapsed;
    let prevNonBlank = state.normPrevNonBlank;
    let minIndent = state.normMinIndent;
    const prevCollapsedLen = normCollapsed.length;
    for (let i = state.normConsumed; i < prefixLines.length; i++) {
      const line = prefixLines[i]!;
      if (!isBlankLine(line)) {
        normCollapsed.push(line);
        prevNonBlank = true;
        if (minIndent > 0) {
          const indent = leadingWhitespaceCount(line);
          if (indent < minIndent) minIndent = indent;
        }
      } else if (normCollapsed.length > 0 && prevNonBlank) {
        normCollapsed.push(line);
        prevNonBlank = false;
      }
    }
    state.normConsumed = prefixLines.length;
    state.normPrevNonBlank = prevNonBlank;
    state.normMinIndent = minIndent;

    const normDedented = state.normDedented;
    const normLineKinds = state.normLineKinds;
    if (state.normDedentedIndent !== minIndent) {
      normDedented.length = normCollapsed.length;
      normLineKinds.length = normCollapsed.length;
      if (minIndent > 0 && Number.isFinite(minIndent)) {
        for (let i = 0; i < normCollapsed.length; i++) {
          const d = normCollapsed[i]!.slice(minIndent);
          normDedented[i] = d;
          normLineKinds[i] = classifyCleanText(d);
        }
      } else {
        for (let i = 0; i < normCollapsed.length; i++) {
          const d = normCollapsed[i]!;
          normDedented[i] = d;
          normLineKinds[i] = classifyCleanText(d);
        }
      }
      state.normDedentedIndent = minIndent;
      state.stableVersion++;
    } else if (normCollapsed.length > prevCollapsedLen) {
      if (minIndent > 0 && Number.isFinite(minIndent)) {
        for (let i = prevCollapsedLen; i < normCollapsed.length; i++) {
          const d = normCollapsed[i]!.slice(minIndent);
          normDedented.push(d);
          normLineKinds.push(classifyCleanText(d));
        }
      } else {
        for (let i = prevCollapsedLen; i < normCollapsed.length; i++) {
          const d = normCollapsed[i]!;
          normDedented.push(d);
          normLineKinds.push(classifyCleanText(d));
        }
      }
    }

    let body: readonly string[];
    let bodyKinds: readonly number[] | undefined;
    let stablePrefixLen: number;
    if (isBlankLine(tailLine)) {
      if (!prevNonBlank && normDedented.length > 0) {
        stablePrefixLen = normDedented.length - 1;
        body = normDedented.slice(0, stablePrefixLen);
        bodyKinds = normLineKinds.slice(0, stablePrefixLen);
      } else {
        stablePrefixLen = normDedented.length;
        body = normDedented;
        bodyKinds = normLineKinds;
      }
    } else {
      const tailIndent = leadingWhitespaceCount(tailLine);
      if (normCollapsed.length === 0) {
        const d = tailIndent > 0 ? tailLine.slice(tailIndent) : tailLine;
        body = [d];
        bodyKinds = [classifyCleanText(d)];
        stablePrefixLen = 0;
      } else if (tailIndent >= minIndent) {
        const dedentedTail = minIndent > 0 && Number.isFinite(minIndent) ? tailLine.slice(minIndent) : tailLine;
        const combined = new Array<string>(normDedented.length + 1);
        const kinds = new Array<number>(normDedented.length + 1);
        for (let i = 0; i < normDedented.length; i++) {
          combined[i] = normDedented[i]!;
          kinds[i] = normLineKinds[i]!;
        }
        combined[normDedented.length] = dedentedTail;
        kinds[normDedented.length] = classifyCleanText(dedentedTail);
        body = combined;
        bodyKinds = kinds;
        stablePrefixLen = normDedented.length;
      } else {
        const combined = new Array<string>(normCollapsed.length + 1);
        const kinds = new Array<number>(normCollapsed.length + 1);
        if (tailIndent > 0) {
          for (let i = 0; i < normCollapsed.length; i++) {
            const d = normCollapsed[i]!.slice(tailIndent);
            combined[i] = d;
            kinds[i] = classifyCleanText(d);
          }
          const dt = tailLine.slice(tailIndent);
          combined[normCollapsed.length] = dt;
          kinds[normCollapsed.length] = classifyCleanText(dt);
        } else {
          for (let i = 0; i < normCollapsed.length; i++) {
            const d = normCollapsed[i]!;
            combined[i] = d;
            kinds[i] = classifyCleanText(d);
          }
          combined[normCollapsed.length] = tailLine;
          kinds[normCollapsed.length] = classifyCleanText(tailLine);
        }
        body = combined;
        bodyKinds = kinds;
        stablePrefixLen = 0;
      }
    }

    const result: InternalAnalyzedClaudeBash = {
      body,
      bodyKinds,
      errorLine: undefined,
      warning: undefined,
      stableVersion: state.stableVersion,
      stablePrefixLen,
    };
    state.outputRevision = member.outputRevision;
    state.contentRef = content;
    state.singleText = singleText;
    state.detailsRef = member.details;
    state.status = member.status;
    state.result = result;
    return result;
  }

  // Materialize full lines for failed/truncated/multi-block commands.
  let lines: string[];
  if (singleBlock) {
    if (!state.hasAnyLines) {
      lines = [];
    } else {
      const prefixLines = state.prefixLines ?? [];
      lines = new Array<string>(prefixLines.length + 1);
      for (let i = 0; i < prefixLines.length; i++) lines[i] = prefixLines[i]!;
      lines[prefixLines.length] = state.tailLine;
    }
  } else {
    lines = multiLines ?? [];
  }

  let bodyEnd = lines.length;
  let errorLine: { text: string; color: "error" | "warning" } | undefined;

  if (member.status === "failed" && lines.length > 0) {
    const last = lines[lines.length - 1] ?? "";
    const hasBlankBefore = lines.length === 1 || lines[lines.length - 2] === "";
    if (hasBlankBefore) {
      const exit = EXIT_CODE_RE.exec(last);
      if (exit) {
        errorLine = { text: `Error: Exit code ${exit[1]}`, color: "error" };
        bodyEnd = Math.max(0, lines.length - 2);
      } else if (last === "Command aborted") {
        errorLine = { text: "Interrupted", color: "warning" };
        bodyEnd = Math.max(0, lines.length - 2);
      } else if (TIMEOUT_RE.test(last)) {
        errorLine = { text: `Error: ${last}`, color: "warning" };
        bodyEnd = Math.max(0, lines.length - 2);
      }
    }
    errorLine ??= { text: "Error: Command failed", color: "error" };
  }

  if (warning && bodyEnd > 0 && lines[bodyEnd - 1]!.startsWith("[Showing ")) {
    bodyEnd--;
  }
  const emptySentinel = !errorLine && member.status === "completed" && bodyEnd === 1 && lines[0] === "(no output)";
  const body = emptySentinel ? [] : normalizeBashBody(lines, bodyEnd);
  const result: InternalAnalyzedClaudeBash = {
    body,
    errorLine,
    warning,
    stableVersion: state.stableVersion,
    stablePrefixLen: 0,
  };

  state.outputRevision = member.outputRevision;
  state.contentRef = content;
  state.singleText = singleText;
  state.detailsRef = member.details;
  state.status = member.status;
  state.result = result;
  return result;
}

/** Split a Bash result into body rows, the trailing status line and the truncation warning. */
export function analyzeClaudeBash(member: BashMember): AnalyzedClaudeBash {
  const internal = analyzeClaudeBashInternal(member);
  return {
    body: internal.body.slice(),
    errorLine: internal.errorLine,
    warning: internal.warning,
  };
}

const BASH_COLLAPSE_LIMIT = BASH_HEAD + BASH_TAIL + 1;
/** Every theme token a Bash member can paint: heading dot/name/args, body rows, error line and warning. */
const BASH_THEME_TOKENS = ["accent", "success", "error", "warning", "text", "dim", "muted", "toolOutput"] as const;

const bashThemeKey = createThemeKeyMemo("cb", (theme) => {
  let payload = `${theme.getColorMode()}\0${theme.bold("x")}`;
  for (let i = 0; i < BASH_THEME_TOKENS.length; i++) {
    payload += `\0${theme.fg(BASH_THEME_TOKENS[i]!, "x")}`;
  }
  return payload;
});

type BashRowColor = "toolOutput" | "dim" | "error" | "warning";

function isPrintableAscii(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

function isNonSpacePrintableAscii(line: string): boolean {
  const len = line.length;
  if (len === 0) return false;
  for (let i = 0; i < len; i++) {
    const c = line.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) return false;
  }
  return true;
}

function countPlainAsciiRows(line: string, width: number): number {
  let rows = 0;
  let curLen = 0;
  let i = 0;
  const len = line.length;
  while (i < len) {
    const isSpace = line.charCodeAt(i) === 0x20;
    const start = i;
    if (isSpace) {
      while (i < len && line.charCodeAt(i) === 0x20) i++;
    } else {
      while (i < len && line.charCodeAt(i) !== 0x20) i++;
    }
    const tokLen = i - start;
    if (!isSpace && tokLen > width) {
      if (curLen > 0) {
        rows++;
        curLen = 0;
      }
      const fullChunks = Math.floor((tokLen - 1) / width);
      rows += fullChunks;
      curLen = tokLen - fullChunks * width;
      continue;
    }
    if (curLen + tokLen > width && curLen > 0) {
      rows++;
      curLen = isSpace ? 0 : tokLen;
    } else {
      curLen += tokLen;
    }
  }
  if (curLen > 0) rows++;
  return rows > 0 ? rows : 1;
}

/**
 * Single-pass zero-concat plain-ASCII word wrapper matching `wrapPlainSingleLine` in `shared/ui/layout.ts`,
 * pushing styled rows directly into `out` (and optionally `prefixRows`). Returns number of emitted rows.
 */
function pushWrappedPlainAscii(
  line: string,
  width: number,
  firstOpen: string,
  contOpen: string,
  close: string,
  out: string[],
  prefixRows: string[] | undefined,
): number {
  let emitted = 0;
  let lineStart = -1;
  let lineEnd = -1;
  let i = 0;
  const len = line.length;

  const flushSlice = (s: number, e: number): void => {
    const seg = s < e ? line.slice(s, e) : "";
    const row = `${emitted === 0 ? firstOpen : contOpen}${seg}${close}`;
    out.push(row);
    if (prefixRows !== undefined) prefixRows.push(row);
    emitted++;
  };

  const flushCurrent = (): void => {
    let e = lineEnd;
    while (e > lineStart && line.charCodeAt(e - 1) === 0x20) e--;
    flushSlice(lineStart, e);
    lineStart = -1;
    lineEnd = -1;
  };

  while (i < len) {
    const isSpace = line.charCodeAt(i) === 0x20;
    const start = i;
    if (isSpace) {
      while (i < len && line.charCodeAt(i) === 0x20) i++;
    } else {
      while (i < len && line.charCodeAt(i) !== 0x20) i++;
    }
    const tokLen = i - start;
    if (!isSpace && tokLen > width) {
      if (lineStart >= 0) flushCurrent();
      let pos = start;
      while (i - pos > width) {
        flushSlice(pos, pos + width);
        pos += width;
      }
      lineStart = pos;
      lineEnd = i;
      continue;
    }
    const curLen = lineStart >= 0 ? lineEnd - lineStart : 0;
    if (curLen + tokLen > width && curLen > 0) {
      flushCurrent();
      if (!isSpace) {
        lineStart = start;
        lineEnd = i;
      }
    } else {
      if (lineStart < 0) lineStart = start;
      lineEnd = i;
    }
  }
  if (lineStart >= 0) flushCurrent();
  if (emitted === 0) flushSlice(0, 0);
  return emitted;
}

/** Collapsed rows chosen exactly as from `body.flatMap(l => wrapTextWithAnsi(l, width))`, without materializing hidden rows. */
function collapsedBashRows(
  body: readonly string[],
  bodyKinds: readonly number[] | undefined,
  width: number,
  expandKeys: string,
  aux?: BashRenderAuxCache,
  stableVersion = 0,
  stablePrefixLen = 0,
): Array<{ text: string; color: BashRowColor }> {
  const bodyLen = body.length;
  let total = 0;
  if (aux !== undefined) {
    if (aux.collapsedWidth !== width) {
      aux.collapsedWidth = width;
      aux.collapsedCounts.clear();
      aux.collapsedBodyCount = 0;
      aux.collapsedTotalRows = 0;
      aux.collapsedStableVersion = stableVersion;
    } else if (aux.collapsedStableVersion !== stableVersion || stablePrefixLen < aux.collapsedBodyCount) {
      aux.collapsedBodyCount = 0;
      aux.collapsedTotalRows = 0;
      aux.collapsedStableVersion = stableVersion;
    }
    const countCache = aux.collapsedCounts;
    const startIdx = aux.collapsedBodyCount;
    total = aux.collapsedTotalRows;
    const commitEnd = Math.min(bodyLen, stablePrefixLen);
    for (let i = startIdx; i < commitEnd; i++) {
      const line = body[i]!;
      if (line.length === 0) {
        total += 1;
        continue;
      }
      const kind = bodyKinds !== undefined ? bodyKinds[i]! : classifyCleanText(line);
      if (kind !== 0 && line.length <= width) {
        total += 1;
        continue;
      }
      if (kind === 2) {
        total += countPlainAsciiRows(line, width);
        continue;
      }
      let count = countCache.get(line);
      if (count === undefined) {
        count = countWrappedSingleLineFast(line, width);
        if (countCache.size >= MAX_BASH_AUX_CACHE_ENTRIES) countCache.clear();
        countCache.set(line, count);
      }
      total += count;
    }
    aux.collapsedBodyCount = commitEnd;
    aux.collapsedTotalRows = total;
    for (let i = commitEnd; i < bodyLen; i++) {
      const line = body[i]!;
      if (line.length === 0) {
        total += 1;
        continue;
      }
      const kind = bodyKinds !== undefined ? bodyKinds[i]! : classifyCleanText(line);
      if (kind !== 0 && line.length <= width) {
        total += 1;
        continue;
      }
      if (kind === 2) {
        total += countPlainAsciiRows(line, width);
        continue;
      }
      let count = countCache.get(line);
      if (count === undefined) {
        count = countWrappedSingleLineFast(line, width);
        if (countCache.size >= MAX_BASH_AUX_CACHE_ENTRIES) countCache.clear();
        countCache.set(line, count);
      }
      total += count;
    }
  } else {
    for (let i = 0; i < bodyLen; i++) {
      const line = body[i]!;
      if (line.length === 0) {
        total += 1;
      } else {
        const kind = bodyKinds !== undefined ? bodyKinds[i]! : classifyCleanText(line);
        if (kind !== 0 && line.length <= width) {
          total += 1;
        } else if (kind === 2) {
          total += countPlainAsciiRows(line, width);
        } else {
          total += countWrappedSingleLineFast(line, width);
        }
      }
    }
  }

  if (total <= BASH_COLLAPSE_LIMIT) {
    const rows: Array<{ text: string; color: BashRowColor }> = [];
    for (let i = 0; i < bodyLen; i++) {
      const line = body[i]!;
      if (line.length === 0 || (line.length <= width && (bodyKinds !== undefined ? bodyKinds[i]! !== 0 : isSingleCellCleanText(line)))) {
        rows.push({ text: line, color: "toolOutput" });
      } else {
        const wrapped = wrapSingleLineFast(line, width);
        for (let j = 0; j < wrapped.length; j++) {
          rows.push({ text: wrapped[j]!, color: "toolOutput" });
        }
      }
    }
    return rows;
  }

  const head: string[] = [];
  for (let at = 0; at < bodyLen && head.length < BASH_HEAD; at++) {
    const line = body[at]!;
    if (line.length === 0 || (line.length <= width && (bodyKinds !== undefined ? bodyKinds[at]! !== 0 : isSingleCellCleanText(line)))) {
      head.push(line);
    } else if (line.length > width * BASH_HEAD && isNonSpacePrintableAscii(line)) {
      const needed = BASH_HEAD - head.length;
      for (let idx = 0; idx < needed; idx++) {
        head.push(line.slice(idx * width, (idx + 1) * width));
      }
    } else {
      const wrapped = wrapSingleLineFast(line, width);
      for (let idx = 0; idx < wrapped.length && head.length < BASH_HEAD; idx++) {
        head.push(wrapped[idx]!);
      }
    }
  }

  const tail: string[] = [];
  for (let at = bodyLen - 1; at >= 0 && tail.length < BASH_TAIL; at--) {
    const line = body[at]!;
    if (line.length === 0 || (line.length <= width && (bodyKinds !== undefined ? bodyKinds[at]! !== 0 : isSingleCellCleanText(line)))) {
      tail.unshift(line);
    } else if (line.length > width * BASH_TAIL && isNonSpacePrintableAscii(line)) {
      const count = Math.ceil(line.length / width);
      const needed = Math.min(count, BASH_TAIL - tail.length);
      for (let offset = 0; offset < needed; offset++) {
        const idx = count - 1 - offset;
        tail.unshift(line.slice(idx * width, (idx + 1) * width));
      }
    } else {
      const wrapped = wrapSingleLineFast(line, width);
      for (let idx = wrapped.length - 1; idx >= 0 && tail.length < BASH_TAIL; idx--) {
        tail.unshift(wrapped[idx]!);
      }
    }
  }

  const hidden = total - head.length - tail.length;
  const rows: Array<{ text: string; color: BashRowColor }> = [];
  for (let i = 0; i < head.length; i++) rows.push({ text: head[i]!, color: "toolOutput" });
  rows.push({ text: `… +${hidden} lines${expandKeys ? ` (${expandKeys} to expand)` : ""}`, color: "dim" });
  for (let i = 0; i < tail.length; i++) rows.push({ text: tail[i]!, color: "toolOutput" });
  return rows;
}

function formatBashRow(
  lead: string,
  color: BashRowColor,
  text: string,
  theme: Theme,
  safeWidth: number,
  contentWidth: number,
  canSkipFit: boolean,
  toolOutPair?: readonly [string, string],
): string {
  const painted = color === "toolOutput" && toolOutPair !== undefined
    ? `${lead}${toolOutPair[0]}${text}${toolOutPair[1]}`
    : `${lead}${theme.fg(color, text)}`;
  if (canSkipFit && (text.length === 0 || (text.length <= contentWidth && isSingleCellCleanText(text)))) {
    return painted;
  }
  return fitToWidth(painted, safeWidth, ELLIPSIS_OPTS);
}

function renderClaudeBashMember(
  member: BashMember,
  expanded: boolean,
  theme: Theme,
  safeWidth: number,
  expandKeys: string,
  themeKey: string,
  themeToken: object | undefined,
): string[] {
  const out: string[] = [];
  const analysis = analyzeClaudeBashInternal(member);
  const { body, bodyKinds, errorLine, warning, stableVersion, stablePrefixLen } = analysis;
  const status: ToolStatus = errorLine?.color === "warning" ? "interrupted" : member.status;
  const cmd = cleanSingleLinePath(member.command || "…");
  out.push(claudeCallHeading(theme, status, "Bash", cmd, safeWidth, "", themeToken ?? null));

  const contentWidth = Math.max(1, safeWidth - CONT_INDENT.length);
  const dimPair = getThemeFgPair(theme, "dim", themeToken);
  const toolOutPair = getThemeFgPair(theme, "toolOutput", themeToken);
  // When safeWidth >= 6 on unmodified Theme, `lead` is 5 cols and `contentWidth === safeWidth - 5`,
  // so any single-cell segment with `length <= contentWidth` already fits within `safeWidth`.
  const canSkipFit = safeWidth >= CONT_INDENT.length + 1 && dimPair !== undefined;
  const dimConnector = dimPair ? `${dimPair[0]}${CONNECTOR}${dimPair[1]}` : theme.fg("dim", CONNECTOR);
  const dimIndent = dimPair ? `${dimPair[0]}${CONT_INDENT}${dimPair[1]}` : theme.fg("dim", CONT_INDENT);
  const aux = getBashRenderAuxCache(member);
  let rowIndex = 0;

  if (!body.length) {
    const emptyLabel = member.status === "running" ? "Running…" : "(No output)";
    out.push(formatBashRow(dimConnector, "dim", emptyLabel, theme, safeWidth, contentWidth, canSkipFit));
    rowIndex = 1;
  } else if (expanded) {
    if (aux.expandedWidth !== safeWidth || aux.expandedThemeKey !== themeKey) {
      aux.expandedWidth = safeWidth;
      aux.expandedThemeKey = themeKey;
      aux.expandedRows.clear();
      aux.expandedBodyCount = 0;
      aux.expandedPrefixRows.length = 0;
      aux.expandedStableVersion = stableVersion;
    } else if (aux.expandedStableVersion !== stableVersion || stablePrefixLen < aux.expandedBodyCount) {
      aux.expandedBodyCount = 0;
      aux.expandedPrefixRows.length = 0;
      aux.expandedStableVersion = stableVersion;
    }

    const prefixRows = aux.expandedPrefixRows;
    const startBodyIdx = aux.expandedBodyCount;
    if (startBodyIdx > 0) {
      for (let i = 0; i < prefixRows.length; i++) {
        out.push(prefixRows[i]!);
      }
      rowIndex = prefixRows.length;
    }

    const rowCache = aux.expandedRows;
    const connToolOpen = toolOutPair ? `${dimConnector}${toolOutPair[0]}` : "";
    const indentToolOpen = toolOutPair ? `${dimIndent}${toolOutPair[0]}` : "";
    const toolClose = toolOutPair ? toolOutPair[1] : "";
    const commitEnd = Math.min(body.length, stablePrefixLen);

    for (let i = startBodyIdx; i < body.length; i++) {
      const line = body[i]!;
      const isFirstBodyLine = i === 0;
      const shouldCommit = i < commitEnd;
      const kind = bodyKinds !== undefined ? bodyKinds[i]! : classifyCleanText(line);

      // Short single-cell lines concatenate directly without Map hashing or fitToWidth.
      if (line.length === 0 || (kind !== 0 && line.length <= contentWidth)) {
        const painted = toolOutPair
          ? `${isFirstBodyLine ? connToolOpen : indentToolOpen}${line}${toolClose}`
          : `${isFirstBodyLine ? dimConnector : dimIndent}${theme.fg("toolOutput", line)}`;
        const row = canSkipFit ? painted : fitToWidth(painted, safeWidth, ELLIPSIS_OPTS);
        out.push(row);
        if (shouldCommit) {
          prefixRows.push(row);
          aux.expandedBodyCount = i + 1;
        }
        rowIndex++;
        continue;
      }

      // Wrapped pure-ASCII lines stream directly into `out` with zero intermediate arrays or Map hashing.
      if (kind === 2 && canSkipFit && toolOutPair !== undefined) {
        rowIndex += pushWrappedPlainAscii(
          line,
          contentWidth,
          isFirstBodyLine ? connToolOpen : indentToolOpen,
          indentToolOpen,
          toolClose,
          out,
          shouldCommit ? prefixRows : undefined,
        );
        if (shouldCommit) aux.expandedBodyCount = i + 1;
        continue;
      }

      if (!isFirstBodyLine) {
        const cached = rowCache.get(line);
        if (cached !== undefined) {
          if (typeof cached === "string") {
            out.push(cached);
            if (shouldCommit) prefixRows.push(cached);
            rowIndex++;
          } else {
            for (let j = 0; j < cached.length; j++) {
              const r = cached[j]!;
              out.push(r);
              if (shouldCommit) prefixRows.push(r);
            }
            rowIndex += cached.length;
          }
          if (shouldCommit) aux.expandedBodyCount = i + 1;
          continue;
        }
      }

      const wrapped = wrapSingleLineFast(line, contentWidth);
      const segmentsFitDirect = kind !== 0 && canSkipFit && toolOutPair !== undefined;
      if (wrapped.length === 1) {
        const row = segmentsFitDirect
          ? `${isFirstBodyLine ? connToolOpen : indentToolOpen}${wrapped[0]!}${toolClose}`
          : formatBashRow(
            isFirstBodyLine ? dimConnector : dimIndent,
            "toolOutput",
            wrapped[0]!,
            theme,
            safeWidth,
            contentWidth,
            canSkipFit,
            toolOutPair,
          );
        if (!isFirstBodyLine) {
          if (rowCache.size >= MAX_BASH_AUX_CACHE_ENTRIES) rowCache.clear();
          rowCache.set(line, row);
        }
        out.push(row);
        if (shouldCommit) {
          prefixRows.push(row);
          aux.expandedBodyCount = i + 1;
        }
        rowIndex++;
      } else {
        const rendered = isFirstBodyLine ? undefined : new Array<string>(wrapped.length);
        for (let j = 0; j < wrapped.length; j++) {
          const row = segmentsFitDirect
            ? `${isFirstBodyLine && j === 0 ? connToolOpen : indentToolOpen}${wrapped[j]!}${toolClose}`
            : formatBashRow(
              isFirstBodyLine && j === 0 ? dimConnector : dimIndent,
              "toolOutput",
              wrapped[j]!,
              theme,
              safeWidth,
              contentWidth,
              canSkipFit,
              toolOutPair,
            );
          if (rendered !== undefined) rendered[j] = row;
          out.push(row);
          if (shouldCommit) prefixRows.push(row);
        }
        if (rendered !== undefined) {
          if (rowCache.size >= MAX_BASH_AUX_CACHE_ENTRIES) rowCache.clear();
          rowCache.set(line, rendered);
        }
        if (shouldCommit) aux.expandedBodyCount = i + 1;
        rowIndex += wrapped.length;
      }
    }
  } else {
    const rows = collapsedBashRows(body, bodyKinds, contentWidth, expandKeys, aux, stableVersion, stablePrefixLen);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      out.push(formatBashRow(rowIndex === 0 ? dimConnector : dimIndent, row.color, row.text, theme, safeWidth, contentWidth, canSkipFit, toolOutPair));
      rowIndex++;
    }
  }

  if (errorLine) {
    out.push(formatBashRow(rowIndex === 0 ? dimConnector : dimIndent, errorLine.color, errorLine.text, theme, safeWidth, contentWidth, canSkipFit));
  }
  if (warning) {
    for (const wrapped of wrapTextWithAnsiFast(warning, contentWidth)) {
      out.push(fitToWidth(`${CONT_INDENT}${theme.fg("warning", wrapped)}`, safeWidth));
    }
  }
  return out;
}

interface BashMemberSnapshot {
  readonly member: BashMember;
  readonly cache: BashMember["cache"];
  readonly outputRevision: number;
  readonly content: BashMember["content"];
  readonly details: BashMember["details"];
  readonly status: BashMember["status"];
  readonly commandRevision: number;
}

interface CachedBashGroupFrame {
  width: number;
  expanded: boolean;
  expandKeys: string;
  themeToken: object;
  memberCount: number;
  singleMember?: BashMember;
  singleCache?: BashMember["cache"];
  singleOutputRevision: number;
  singleContent: BashMember["content"];
  singleDetails: BashMember["details"];
  singleStatus?: BashMember["status"];
  singleCommandRevision: number;
  snapshots?: BashMemberSnapshot[];
  lines: string[];
}

const bashGroupFrameCache = new WeakMap<BashGroup, CachedBashGroupFrame>();

export function renderClaudeBashGroup(
  group: BashGroup,
  expanded: boolean,
  theme: Theme,
  availableWidth: number,
  expandKeys: string,
): string[] {
  const safeWidth = normalizeWidth(availableWidth);
  if (!safeWidth) return [];
  const members = group.members;
  const memberCount = members.length;
  const themeToken = getThemeMemoToken(theme);

  if (themeToken !== undefined && memberCount > 0) {
    const cached = bashGroupFrameCache.get(group);
    if (
      cached !== undefined
      && cached.width === safeWidth
      && cached.expanded === expanded
      && cached.expandKeys === expandKeys
      && cached.themeToken === themeToken
      && cached.memberCount === memberCount
    ) {
      if (memberCount === 1) {
        const m = members[0]!;
        if (
          cached.singleMember === m
          && cached.singleCache === m.cache
          && m.cache.active
          && cached.singleOutputRevision === m.outputRevision
          && cached.singleContent === m.content
          && cached.singleDetails === m.details
          && cached.singleStatus === m.status
          && cached.singleCommandRevision === m.commandRevision
        ) {
          return cached.lines.slice();
        }
      } else if (cached.snapshots !== undefined) {
        let match = true;
        for (let i = 0; i < memberCount; i++) {
          const m = members[i]!;
          const snap = cached.snapshots[i]!;
          if (
            snap.member !== m
            || snap.cache !== m.cache
            || !m.cache.active
            || snap.outputRevision !== m.outputRevision
            || snap.content !== m.content
            || snap.details !== m.details
            || snap.status !== m.status
            || snap.commandRevision !== m.commandRevision
          ) {
            match = false;
            break;
          }
        }
        if (match) return cached.lines.slice();
      }
    }
  }

  const out: string[] = [];
  let themeKey: string | undefined;
  let allActive = themeToken !== undefined && memberCount > 0;
  const snapshots: BashMemberSnapshot[] | undefined = allActive && memberCount > 1
    ? new Array<BashMemberSnapshot>(memberCount)
    : undefined;

  for (let i = 0; i < memberCount; i++) {
    const member = members[i]!;
    if (allActive) {
      if (!member.cache.active) {
        allActive = false;
      } else if (snapshots !== undefined) {
        snapshots[i] = {
          member,
          cache: member.cache,
          outputRevision: member.outputRevision,
          content: member.content,
          details: member.details,
          status: member.status,
          commandRevision: member.commandRevision,
        };
      }
    }
    if (member.status === "pending") continue;
    if (out.length) out.push("");

    const cache = member.cache;
    themeKey ??= bashThemeKey(theme);
    const resolvedThemeKey = themeKey;
    const aux = getBashRenderAuxCache(member);
    if (aux.slotCacheRef !== cache) {
      aux.slotCacheRef = cache;
      aux.memberId = cache.identity(member);
      aux.slotKey = `claude-bash\0${aux.memberId}`;
    }
    const contentId = member.content ? cache.identity(member.content) : -1;
    const detailsId = member.details ? cache.identity(member.details) : -1;
    const key = `cb\0${aux.memberId}\0${member.outputRevision}\0${contentId}\0${detailsId}\0${member.status}\0${member.commandRevision}\0${expanded ? 1 : 0}\0${safeWidth}\0${expandKeys}\0${resolvedThemeKey}`;
    const compute = () => renderClaudeBashMember(member, expanded, theme, safeWidth, expandKeys, resolvedThemeKey, themeToken);
    const lines = cache.linesForRevision
      ? cache.linesForRevision(aux.slotKey, member.outputRevision, key, compute)
      : cache.lines(key, compute);
    for (let j = 0; j < lines.length; j++) out.push(lines[j]!);
  }

  if (allActive && themeToken !== undefined) {
    if (memberCount === 1) {
      const m = members[0]!;
      bashGroupFrameCache.set(group, {
        width: safeWidth,
        expanded,
        expandKeys,
        themeToken,
        memberCount: 1,
        singleMember: m,
        singleCache: m.cache,
        singleOutputRevision: m.outputRevision,
        singleContent: m.content,
        singleDetails: m.details,
        singleStatus: m.status,
        singleCommandRevision: m.commandRevision,
        lines: out.slice(),
      });
    } else if (snapshots !== undefined) {
      bashGroupFrameCache.set(group, {
        width: safeWidth,
        expanded,
        expandKeys,
        themeToken,
        memberCount,
        singleOutputRevision: 0,
        singleContent: undefined,
        singleDetails: undefined,
        singleCommandRevision: 0,
        snapshots,
        lines: out.slice(),
      });
    }
  }

  return out;
}

// ============================================================================
// Claude Code Update(path) / Write(path) Diff Rendering
// ============================================================================

const MAX_DIFF_FG_BUCKETS = 4;
const MAX_DIFF_FG_ENTRIES = 4096;

interface PaintedDiffCode {
  readonly painted: string;
  readonly hasFullReset: boolean;
}

const diffPaintedBuckets = new Map<string, Map<string, PaintedDiffCode>>();
const diffPaintedByArray = new WeakMap<readonly string[], { codeFg: string; entries: Array<PaintedDiffCode | undefined> }>();
const diffAsciiByLines = new WeakMap<readonly DisplayDiffLine[], Uint8Array>();

function getDiffPaintedBucket(codeFg: string): Map<string, PaintedDiffCode> {
  let bucket = diffPaintedBuckets.get(codeFg);
  if (bucket !== undefined) {
    if (diffPaintedBuckets.size > 1) {
      diffPaintedBuckets.delete(codeFg);
      diffPaintedBuckets.set(codeFg, bucket);
    }
    return bucket;
  }
  if (diffPaintedBuckets.size >= MAX_DIFF_FG_BUCKETS) {
    const oldest = diffPaintedBuckets.keys().next().value;
    if (oldest !== undefined) diffPaintedBuckets.delete(oldest);
  }
  bucket = new Map();
  diffPaintedBuckets.set(codeFg, bucket);
  return bucket;
}

function getPaintedDiffCode(
  bucket: Map<string, PaintedDiffCode>,
  highlighted: string,
  codeFg: string,
  fgHasReset: boolean,
): PaintedDiffCode {
  let entry = bucket.get(highlighted);
  if (entry !== undefined) return entry;
  const painted = paintForeground(highlighted, codeFg);
  const hasFullReset = fgHasReset || highlighted.includes("\x1b[0m") || highlighted.includes("\x1b[m");
  entry = { painted, hasFullReset };
  if (bucket.size >= MAX_DIFF_FG_ENTRIES) bucket.clear();
  bucket.set(highlighted, entry);
  return entry;
}

export function renderClaudeMutationSummary(
  tool: "edit" | "write",
  path: string,
  stats: { added: number; removed: number },
  pureAddition: boolean,
  theme: Theme,
  width: number,
): string {
  let summary: string;
  if (tool === "write" && pureAddition) {
    summary = `Wrote ${theme.bold(theme.fg("text", String(stats.added)))} ${stats.added === 1 ? "line" : "lines"} to ${theme.fg("text", path)}`;
  } else {
    const parts: string[] = [];
    if (stats.added > 0) parts.push(`Added ${theme.bold(theme.fg("text", String(stats.added)))} ${stats.added === 1 ? "line" : "lines"}`);
    if (stats.removed > 0) parts.push(`removed ${theme.bold(theme.fg("text", String(stats.removed)))} ${stats.removed === 1 ? "line" : "lines"}`);
    summary = parts.length ? parts.join(", ") : "Updated file";
  }
  return fitToWidth(`${theme.fg("dim", CONNECTOR)}${theme.fg("muted", summary)}`, width, ELLIPSIS_OPTS);
}

export function renderClaudeDiff(
  lines: readonly DisplayDiffLine[],
  theme: Theme,
  width: number,
  path: string,
  lineNumberWidth: number,
  pureWriteStyle: boolean,
  highlightedLines?: readonly string[],
): string[] {
  const safeWidth = normalizeWidth(width);
  if (!safeWidth || lines.length === 0) return [];

  const themeToken = getThemeMemoToken(theme);
  const isUnmodifiedTheme = themeToken !== undefined;
  const codeFg = theme.getFgAnsi("toolDiffContext");
  const fgHasReset = codeFg.includes("\x1b[0m") || codeFg.includes("\x1b[m");
  const paintedBucket = getDiffPaintedBucket(codeFg);
  let arrayEntries: Array<PaintedDiffCode | undefined> | undefined;
  if (highlightedLines !== undefined) {
    let cachedArr = diffPaintedByArray.get(highlightedLines);
    if (cachedArr === undefined || cachedArr.codeFg !== codeFg || cachedArr.entries.length !== highlightedLines.length) {
      cachedArr = { codeFg, entries: new Array<PaintedDiffCode | undefined>(highlightedLines.length) };
      diffPaintedByArray.set(highlightedLines, cachedArr);
    }
    arrayEntries = cachedArr.entries;
  }
  let asciiFlags: Uint8Array | undefined;
  if (isUnmodifiedTheme) {
    asciiFlags = diffAsciiByLines.get(lines);
    if (asciiFlags === undefined || asciiFlags.length !== lines.length) {
      asciiFlags = new Uint8Array(lines.length);
      for (let i = 0; i < lines.length; i++) {
        const t = lines[i]!.text;
        if (t.length <= 2048 && isPrintableAscii(t)) asciiFlags[i] = 1;
      }
      diffAsciiByLines.set(lines, asciiFlags);
    }
  }

  const blankNum = lineNumberWidth > 0 ? " ".repeat(lineNumberWidth) : "";
  let language: string | undefined | null = null;
  let syntaxFp: string | undefined;
  let hlBucket: HighlightThemeBucket | undefined;
  let hlLangMap: Map<string, HighlightLineEntry> | undefined;
  let hunkRow: string | undefined;
  let addedSign: string | undefined;
  let removedSign: string | undefined;
  let addedBg: string | undefined;
  let removedBg: string | undefined;

  const out = new Array<string>(lines.length);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.kind === "hunk") {
      hunkRow ??= fitToWidth(`${CONT_INDENT}${theme.fg("dim", "⋮")}`, safeWidth);
      out[index] = hunkRow;
      continue;
    }
    const num = line.lineNumber === undefined ? blankNum : String(line.lineNumber).padStart(lineNumberWidth);
    const gutter = `${ANSI_DIM}${ANSI_DEFAULT_FOREGROUND}${num}${ANSI_INTENSITY_RESET}`;
    let coloredCode: string;
    let hasFullReset: boolean;
    const arrayEntry = arrayEntries !== undefined ? arrayEntries[index] : undefined;
    if (arrayEntry !== undefined) {
      coloredCode = arrayEntry.painted;
      hasFullReset = arrayEntry.hasFullReset;
    } else {
      const highlighted = highlightedLines?.[index] ?? line.highlightedText;
      if (highlighted !== undefined) {
        const entry = getPaintedDiffCode(paintedBucket, highlighted, codeFg, fgHasReset);
        if (arrayEntries !== undefined && highlightedLines?.[index] !== undefined) {
          arrayEntries[index] = entry;
        }
        coloredCode = entry.painted;
        hasFullReset = entry.hasFullReset;
      } else {
        if (language === null) language = getLanguageFromPath(path);
        if (language) {
          if (hlBucket === undefined) {
            syntaxFp ??= getEditSyntaxFingerprint(theme);
            hlBucket = getHighlightThemeBucket(syntaxFp);
            hlLangMap = hlBucket.byLang.get(language);
            if (hlLangMap === undefined) {
              hlLangMap = new Map();
              hlBucket.byLang.set(language, hlLangMap);
            }
          }
          let hlEntry = hlLangMap!.get(line.text);
          if (hlEntry === undefined) {
            hlEntry = getOrComputeHighlightedLine(hlBucket, hlLangMap!, line.text, language, codeFg, 2048);
            hlLangMap = hlBucket.byLang.get(language)!;
          } else if (hlEntry.fg !== codeFg) {
            hlEntry.fg = codeFg;
            hlEntry.painted = paintForeground(hlEntry.hl, codeFg);
          }
          coloredCode = hlEntry.painted;
          hasFullReset = fgHasReset || hlEntry.hl.includes("\x1b[0m") || hlEntry.hl.includes("\x1b[m");
        } else {
          const entry = getPaintedDiffCode(paintedBucket, line.text, codeFg, fgHasReset);
          coloredCode = entry.painted;
          hasFullReset = entry.hasFullReset;
        }
      }
    }

    const textLen = line.text.length;
    const isAsciiSafe = asciiFlags !== undefined && asciiFlags[index] === 1;
    if (pureWriteStyle) {
      const totalW = 7 + num.length + textLen;
      const rawRow = `${CONT_INDENT}${gutter}  ${coloredCode}`;
      out[index] = isAsciiSafe && totalW <= safeWidth
        ? rawRow
        : fitToWidth(rawRow, safeWidth, ELLIPSIS_OPTS);
      continue;
    }

    const totalW = 9 + num.length + textLen;
    const fitsFast = isAsciiSafe && totalW <= safeWidth;

    if (line.kind === "added") {
      addedSign ??= theme.fg("success", "+");
      addedBg ??= theme.getBgAnsi("toolSuccessBg");
      if (fitsFast) {
        const padSpaces = safeWidth > totalW ? " ".repeat(safeWidth - totalW) : "";
        const row = `${CONT_INDENT}${gutter} ${addedSign}  ${coloredCode}${padSpaces}`;
        out[index] = hasFullReset ? paintFittedBackground(row, addedBg) : `${addedBg}${row}${ANSI_BG_RESET}`;
      } else {
        const row = fitToWidth(`${CONT_INDENT}${gutter} ${addedSign}  ${coloredCode}`, safeWidth, ELLIPSIS_PAD_OPTS);
        out[index] = paintFittedBackground(row, addedBg);
      }
    } else if (line.kind === "removed") {
      removedSign ??= theme.fg("error", "-");
      removedBg ??= theme.getBgAnsi("toolErrorBg");
      const body = `${ANSI_DIM}${coloredCode}${ANSI_INTENSITY_RESET}`;
      if (fitsFast) {
        const padSpaces = safeWidth > totalW ? " ".repeat(safeWidth - totalW) : "";
        const row = `${CONT_INDENT}${gutter} ${removedSign}  ${body}${padSpaces}`;
        out[index] = hasFullReset ? paintFittedBackground(row, removedBg, ANSI_DIM) : `${removedBg}${row}${ANSI_BG_RESET}`;
      } else {
        const row = fitToWidth(`${CONT_INDENT}${gutter} ${removedSign}  ${body}`, safeWidth, ELLIPSIS_PAD_OPTS);
        out[index] = paintFittedBackground(row, removedBg, ANSI_DIM);
      }
    } else {
      const rawRow = `${CONT_INDENT}${gutter}    ${coloredCode}`;
      out[index] = fitsFast ? rawRow : fitToWidth(rawRow, safeWidth, ELLIPSIS_OPTS);
    }
  }
  return out;
}

export function renderClaudeConnectorLine(
  text: string,
  color: "accent" | "muted" | "dim" | "error" | "warning" | "success",
  theme: Theme,
  width: number,
): string {
  return fitToWidth(`${theme.fg("dim", CONNECTOR)}${theme.fg(color, text)}`, width, ELLIPSIS_OPTS);
}

export function renderClaudeDiffTruncation(hiddenLines: SourceLineCount, theme: Theme, width: number, expandKeys: string): string {
  return fitToWidth(`${CONT_INDENT}${theme.fg("dim", `… +${hiddenLines} lines${expandKeys ? ` (${expandKeys} to expand)` : ""}`)}`, width);
}

// ============================================================================
// Claude Code generic tool renderer for grep / find / ls via registerToolRenderer
// ============================================================================

function formatGenericArgs(toolName: string, args: Record<string, unknown> | undefined): string {
  if (!args) return "";
  if (toolName === "grep") {
    const p = typeof args.pattern === "string" ? args.pattern : "";
    const path = typeof args.path === "string" ? `, path: "${args.path}"` : "";
    return `pattern: "${p}"${path}`;
  }
  if (toolName === "find") {
    return typeof args.pattern === "string" ? `pattern: "${args.pattern}"` : "";
  }
  if (toolName === "ls") {
    return typeof args.path === "string" ? args.path : ".";
  }
  return "";
}

function mapToolDisplayName(toolName: string): string {
  if (toolName === "grep") return "Search";
  if (toolName === "find") return "Glob";
  if (toolName === "ls") return "List";
  return toolName;
}

function summarizeGenericOutput(
  toolName: ExploreToolKind,
  parsed: ParsedExploreOutput,
): { summary: string; expandable: boolean } {
  if (parsed.emptySentinel) {
    return { summary: parsed.emptySentinel, expandable: false };
  }
  if (parsed.itemCount === 0) {
    const fallback = toolName === "grep" ? "No matches found" : toolName === "find" ? "No files found matching pattern" : "(empty directory)";
    return { summary: fallback, expandable: false };
  }
  if (toolName === "grep") {
    const noun = parsed.hasGrepContext
      ? plural(parsed.itemCount, "line", "lines")
      : plural(parsed.itemCount, "match", "matches");
    return { summary: `Found ${noun}`, expandable: true };
  }
  if (toolName === "find") {
    return { summary: `Found ${plural(parsed.itemCount, "file", "files")}`, expandable: true };
  }
  return { summary: plural(parsed.itemCount, "entry", "entries"), expandable: true };
}

function formatGenericTruncationDetails(details: unknown): string | undefined {
  if (!details || typeof details !== "object") return undefined;
  const d = details as {
    matchLimitReached?: number;
    resultLimitReached?: number;
    entryLimitReached?: number;
    linesTruncated?: boolean;
    truncation?: { truncated?: boolean; maxBytes?: number };
  };
  const warnings: string[] = [];
  if (typeof d.matchLimitReached === "number") warnings.push(`${d.matchLimitReached} matches limit`);
  if (typeof d.resultLimitReached === "number") warnings.push(`${d.resultLimitReached} results limit`);
  if (typeof d.entryLimitReached === "number") warnings.push(`${d.entryLimitReached} entries limit`);
  if (d.truncation?.truncated) {
    const kb = Math.round(((d.truncation.maxBytes ?? 51200) / 1024) * 10) / 10;
    warnings.push(`${kb}KB limit`);
  }
  if (d.linesTruncated) warnings.push("some lines truncated");
  return warnings.length ? `[Truncated: ${warnings.join(", ")}]` : undefined;
}

interface GenericRendererState {
  status?: ToolStatus;
  claudeCall?: ResponsiveLinesComponent;
}

function compOf(prev: Component | undefined): ResponsiveLinesComponent {
  return prev instanceof ResponsiveLinesComponent ? prev : new ResponsiveLinesComponent();
}

function createGenericToolRenderer(
  toolName: ExploreToolKind,
  getKeybindings: () => Pick<KeybindingsManager, "getKeys"> | undefined,
): ToolRenderers {
  const label = mapToolDisplayName(toolName);
  return {
    renderShell: "self",
    renderCall(args, theme, context) {
      const state = context.state as GenericRendererState;
      const outputPad = normalizeOutputPad(context.outputPad);
      const comp = compOf(context.lastComponent ?? state.claudeCall);
      state.claudeCall = comp;
      const argText = formatGenericArgs(toolName, args as Record<string, unknown>);
      comp.setRenderer((width) => {
        const pad = resolveOutputPad(width, outputPad);
        const status = state.status ?? resolveExploreCallStatus(
          {
            isPartial: context.isPartial ?? true,
            isError: Boolean(context.isError),
            executionStarted: Boolean(context.executionStarted),
          },
          { distinguishPending: true },
        );
        return padOutputLines([claudeCallHeading(theme, status, label, argText, width - pad * 2)], width, pad);
      }, { linesAlreadyFit: true });
      return comp;
    },
    renderResult(result, options, theme, context) {
      const state = context.state as GenericRendererState;
      const outputPad = normalizeOutputPad(context.outputPad);
      const comp = compOf(context.lastComponent);
      const nextStatus = resolveExploreCallStatus(
        {
          isPartial: options.isPartial,
          isError: Boolean(context.isError),
          executionStarted: true,
        },
        { distinguishPending: true },
      );
      if (state.status !== nextStatus) {
        state.status = nextStatus;
        state.claudeCall?.invalidate();
      }

      if (options.isPartial) {
        comp.setRendererIfChanged("partial", () => [], { linesAlreadyFit: true });
        return comp;
      }

      const rawText = extractResultText(result.content);
      const args = context.args && typeof context.args === "object" ? (context.args as Record<string, unknown>) : {};

      if (context.isError) {
        if (!options.expanded) {
          const nl = rawText.indexOf("\n");
          const firstRaw = nl === -1 ? rawText : rawText.slice(0, nl);
          const firstClean = cleanInlineText(firstRaw);
          const first = firstClean
            || (rawText.length > 0 ? parseExploreOutput(toolName, rawText, result.details, args).notices[0] : undefined)
            || "Failed";
          comp.setRenderer((width) => {
            const safeWidth = normalizeWidth(width);
            if (!safeWidth) return [];
            const pad = resolveOutputPad(safeWidth, outputPad);
            const inner = safeWidth - pad * 2;
            return padOutputLines([renderClaudeConnectorLine(first, "error", theme, inner)], width, pad);
          }, { linesAlreadyFit: true });
          return comp;
        }
        const errLines = rawText
          ? (rawText.includes("\r\n") ? rawText.replace(/\r\n/gu, "\n").split("\n") : rawText.split("\n"))
          : ["Failed"];
        comp.setRenderer((width) => {
          const safeWidth = normalizeWidth(width);
          if (!safeWidth) return [];
          const pad = resolveOutputPad(safeWidth, outputPad);
          const inner = safeWidth - pad * 2;
          const indent = inner >= CONT_INDENT.length + 2 ? CONT_INDENT : "";
          const lead = indent ? CONNECTOR : "";
          const contentWidth = Math.max(1, inner - indent.length);
          const dimLead = theme.fg("dim", lead);
          const dimIndent = theme.fg("dim", indent);
          const out = wrapExpandedLines(errLines, contentWidth, (segment, isFirst) =>
            fitToWidth(`${isFirst ? dimLead : dimIndent}${theme.fg("error", segment)}`, inner, ELLIPSIS_OPTS),
          );
          return padOutputLines(out, width, pad);
        }, { linesAlreadyFit: true });
        return comp;
      }

      const parsed = parseExploreOutput(toolName, rawText, result.details, args);
      const detailWarning = parsed.notices.length === 0 ? formatGenericTruncationDetails(result.details) : undefined;
      const { summary, expandable } = summarizeGenericOutput(toolName, parsed);
      const allNotices = parsed.notices.length > 0 ? parsed.notices : (detailWarning ? [detailWarning] : []);
      const hintContext = context as Partial<HostKeybindingHints>;

      comp.setRenderer((width) => {
        const safeWidth = normalizeWidth(width);
        if (!safeWidth) return [];
        const pad = resolveOutputPad(safeWidth, outputPad);
        const inner = safeWidth - pad * 2;
        const indent = inner >= CONT_INDENT.length + 2 ? CONT_INDENT : "";
        const contentWidth = Math.max(1, inner - indent.length);
        const expandKeys = !options.expanded && expandable
          ? resolveKeyText(hintContext, getKeybindings(), "app.tools.expand")
          : "";
        const hint = expandKeys ? theme.fg("dim", ` (${expandKeys} to expand)`) : "";
        const out = [fitToWidth(`${theme.fg("dim", CONNECTOR)}${theme.fg("muted", summary)}${hint}`, inner)];
        if (options.expanded && expandable) {
          const themeToken = getThemeMemoToken(theme);
          const toolOutPair = getThemeFgPair(theme, "toolOutput", themeToken);
          const canSkip = toolOutPair !== undefined && inner >= indent.length + 1;
          const indentOpen = toolOutPair ? `${indent}${toolOutPair[0]}` : "";
          const close = toolOutPair ? toolOutPair[1] : "";
          const wrappedBody = wrapExpandedLines(parsed.bodyLines, contentWidth, (segment) => {
            if (canSkip && (segment.length === 0 || (segment.length <= contentWidth && isSingleCellCleanText(segment)))) {
              return `${indentOpen}${segment}${close}`;
            }
            const painted = toolOutPair ? `${indentOpen}${segment}${close}` : `${indent}${theme.fg("toolOutput", segment)}`;
            return fitToWidth(painted, inner, ELLIPSIS_OPTS);
          });
          for (let i = 0; i < wrappedBody.length; i++) out.push(wrappedBody[i]!);
        }
        for (let i = 0; i < allNotices.length; i++) {
          for (const wrapped of wrapTextWithAnsiFast(allNotices[i]!, contentWidth)) {
            out.push(fitToWidth(`${indent}${theme.fg("warning", wrapped)}`, inner, ELLIPSIS_OPTS));
          }
        }
        return padOutputLines(out, width, pad);
      }, { linesAlreadyFit: true });
      return comp;
    },
  };
}

/** Style grep/find/ls dynamically based on the active theme so mounted cards switch cleanly both ways. */
export function registerClaudeGenericToolRenderer(
  pi: ExtensionAPI,
  getKeybindings: () => Pick<KeybindingsManager, "getKeys"> | undefined,
): void {
  if (typeof pi.registerToolRenderer !== "function") return;
  const renderers: Record<ExploreToolKind, ToolRenderers> = {
    grep: createGenericToolRenderer("grep", getKeybindings),
    find: createGenericToolRenderer("find", getKeybindings),
    ls: createGenericToolRenderer("ls", getKeybindings),
  };
  pi.registerToolRenderer((toolName, next): ToolRenderers | undefined => {
    if (toolName === "grep" || toolName === "find" || toolName === "ls") {
      return renderers[toolName];
    }
    return next();
  });
}
