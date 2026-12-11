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
import { getEditSyntaxFingerprint } from "../../../shared/ui/syntax-palette.js";
import { CLAUDE_RGB, createThemeKeyMemo, fgRgb, measureWidth } from "./claude-palette.js";

const EXPANDED_READ_LINES = 45;
const BASH_HEAD = 2;
const BASH_TAIL = 2;
const CONNECTOR = "  ⎿  ";
const CONT_INDENT = "     ";
const ANSI_DEFAULT_FOREGROUND = "\x1b[39m";
const ANSI_DIM = "\x1b[2m";
const ANSI_INTENSITY_RESET = "\x1b[22m";
const EXIT_CODE_RE = /^Command exited with code (-?[1-9]\d*)$/u;
const TIMEOUT_RE = /^Command timed out after \d+(?:\.\d+)? seconds$/u;
const READ_OFFSET_FOOTER_RE = /^\[\d+ more lines in file\. Use offset=(\d+) to continue\.\]$/u;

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
): string {
  const dot = claudeDot(theme, status);
  const name = theme.bold(fgRgb(CLAUDE_RGB.brightWhite, toolLabel, theme, "text"));
  const prefix = `${dot} ${name}${theme.fg("dim", "(")}`;
  const close = `${theme.fg("dim", ")")}${suffix}`;
  const closeW = suffix ? measureWidth(close) : 1;
  const room = Math.max(4, width - measureWidth(prefix) - closeW);
  return fitToWidth(
    `${prefix}${theme.fg("text", fitToWidth(argText, room, { ellipsis: "…" }))}${close}`,
    width,
    { ellipsis: "…" },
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

interface CachedReadSource {
  readonly hasLines: boolean;
  readonly notice: string;
  readonly lineCount: number;
  first(): string | undefined;
  head(count: number): string[];
}

/** Every field read source parsing reads; the revision covers in-place record updates. */
function readSourceKey(row: ReadRow): string {
  const cache = row.cache;
  return `crs\0${cache.identity(row)}\0${row.revision}\0${row.status}\0${row.offset ?? ""}\0${row.limit ?? ""}\0${row.content ? cache.identity(row.content) : -1}\0${row.details ? cache.identity(row.details) : -1}`;
}

function cachedReadSource(row: ReadRow, sourceKey: string): CachedReadSource {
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
  return {
    hasLines,
    notice: meta[0] ?? "",
    lineCount: Number(meta[1] ?? 0),
    first: () => meta[3],
    head: (count: number) => {
      if (!hasLines || count <= 0) return [];
      const limit = Math.min(count, EXPANDED_READ_LINES);
      const cachedHead = row.cache.lines(`${sourceKey}\0head`, () => sliceBodyHeadLines(getParsed().body, EXPANDED_READ_LINES));
      return cachedHead.length <= limit ? cachedHead : cachedHead.slice(0, limit);
    },
  };
}

const EMPTY_READ_SOURCE: CachedReadSource = { hasLines: false, notice: "", lineCount: 0, first: () => undefined, head: () => [] };

function highlightedReadLines(
  row: ReadRow,
  sourceKey: string,
  shown: readonly string[],
  language: string,
  syntaxFingerprint: string,
): string[] {
  const key = `${sourceKey}\0hl\0${language}\0${shown.length}\0${syntaxFingerprint}`;
  return row.cache.lines(key, () => {
    const seen = new Map<string, string>();
    const out = new Array<string>(shown.length);
    for (let i = 0; i < shown.length; i++) {
      const sanitized = clean(shown[i]!);
      let rendered = seen.get(sanitized);
      if (rendered === undefined) {
        rendered = highlightCode(sanitized.slice(0, 1024), language)[0] ?? sanitized;
        seen.set(sanitized, rendered);
      }
      out[i] = rendered;
    }
    return out;
  });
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
): string[] {
  const path = cleanSingleLinePath(row.path);
  const pending = row.status === "pending" || row.status === "running";
  const failed = row.status === "failed";
  const status: ToolStatus = failed ? fileFailureStatus(row.content) : row.status;
  const image = row.content?.some(b => b.type === "image");
  const source = pending ? EMPTY_READ_SOURCE : cachedReadSource(row, sourceKey);
  const { notice, lineCount } = source;
  const out: string[] = [claudeCallHeading(theme, status, "Read", path || "(unknown)", safeWidth)];
  const dimConnector = theme.fg("dim", CONNECTOR);

  if (pending) {
    out.push(fitToWidth(`${dimConnector}${theme.fg("dim", "Reading…")}`, safeWidth));
    return out;
  }
  if (failed) {
    const err = clean(source.first() ?? "Read failed");
    out.push(fitToWidth(`${dimConnector}${theme.fg(toolStatusColor(status), err)}`, safeWidth, { ellipsis: "…" }));
    return out;
  }
  let summary = image ? "Image loaded" : `Read ${plural(lineCount, "line", "lines")}`;
  if (!image && lineCount > 0 && (row.offset !== undefined || row.limit !== undefined)) {
    summary = `L${row.offset ?? 1}–${(row.offset ?? 1) + lineCount - 1} · ${summary}`;
  }
  if (row.details?.truncation?.truncated) summary += " · truncated";
  out.push(fitToWidth(`${dimConnector}${theme.fg("muted", summary)}${expanded || image ? "" : hint}`, safeWidth));

  if (expanded && source.hasLines) {
    const shown = source.head(EXPANDED_READ_LINES);
    const startOffset = row.offset ?? 1;
    const numW = String(startOffset + shown.length - 1).length;
    const language = getLanguageFromPath(path);
    const code = language
      ? highlightedReadLines(row, sourceKey, shown, language, syntaxFingerprint)
      : shown.map(line => clean(line));
    const contextAnsi = theme.getFgAnsi("toolDiffContext");
    for (let idx = 0; idx < code.length; idx++) {
      const num = String(startOffset + idx).padStart(numW);
      out.push(fitToWidth(`${CONT_INDENT}${theme.fg("dim", `${num}  `)}${paintForeground(code[idx]!, contextAnsi)}`, safeWidth, { ellipsis: "…" }));
    }
    if (lineCount > shown.length) {
      out.push(fitToWidth(`${CONT_INDENT}${theme.fg("dim", `… +${lineCount - shown.length} lines`)}`, safeWidth));
    }
  }
  if (notice && (expanded || row.details?.truncation?.firstLineExceedsLimit)) {
    const contentWidth = Math.max(1, safeWidth - CONT_INDENT.length);
    for (const wrapped of wrapTextWithAnsiFast(clean(notice), contentWidth)) {
      out.push(fitToWidth(`${CONT_INDENT}${theme.fg("dim", wrapped)}`, safeWidth, { ellipsis: "…" }));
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
  const meta = pending
    ? theme.fg("dim", " · reading…")
    : failed
      ? theme.fg(toolStatusColor(status), " · failed")
      : image
        ? theme.fg("dim", " · image loaded")
        : theme.fg("dim", ` · ${plural(lineCount, "line", "lines")}`);
  out.push(fitToWidth(`${theme.fg("dim", lead)}${theme.fg("dim", dir)}${theme.fg("text", file)}${meta}`, safeWidth, { ellipsis: "…" }));

  if (failed) {
    const err = clean(source.first() ?? "Read failed");
    out.push(fitToWidth(`${CONT_INDENT}  ${theme.fg(toolStatusColor(status), err)}`, safeWidth, { ellipsis: "…" }));
  } else if (expanded && !pending && source.hasLines) {
    const shown = source.head(12);
    const startOffset = row.offset ?? 1;
    const numW = String(startOffset + shown.length - 1).length;
    for (let i = 0; i < shown.length; i++) {
      const num = String(startOffset + i).padStart(numW);
      out.push(fitToWidth(`${CONT_INDENT}  ${theme.fg("dim", `${num}  `)}${theme.fg("toolOutput", clean(shown[i]!))}`, safeWidth, { ellipsis: "…" }));
    }
    if (lineCount > shown.length) {
      out.push(fitToWidth(`${CONT_INDENT}  ${theme.fg("dim", `… +${lineCount - shown.length} lines`)}`, safeWidth));
    }
  }
  if (!pending && !failed && notice && (expanded || row.details?.truncation?.firstLineExceedsLimit)) {
    const contentWidth = Math.max(1, safeWidth - CONT_INDENT.length - 2);
    for (const wrapped of wrapTextWithAnsiFast(clean(notice), contentWidth)) {
      out.push(fitToWidth(`${CONT_INDENT}  ${theme.fg("dim", wrapped)}`, safeWidth, { ellipsis: "…" }));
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
  const themeKey = readThemeKey(theme);

  if (members.length === 1) {
    const row = members[0]!;
    const sourceKey = readSourceKey(row);
    // Highlighting only happens in the expanded single-file view.
    const syntaxFingerprint = expanded ? getEditSyntaxFingerprint(theme) : "";
    const key = `crs1\0${sourceKey}\0${row.path}\0${expanded ? 1 : 0}\0${safeWidth}\0${expandKeys}\0${themeKey}\0${syntaxFingerprint}`;
    return cachedReadLayout(row, key, () => {
      const hint = expandKeys ? theme.fg("dim", ` (${expandKeys} to expand)`) : "";
      return renderSingleRead(row, sourceKey, expanded, theme, safeWidth, hint, syntaxFingerprint);
    }).slice();
  }

  const hint = expandKeys ? theme.fg("dim", ` (${expandKeys} to expand)`) : "";
  const anyRunning = members.some(m => m.status === "pending" || m.status === "running");
  const anyFailed = members.some(m => m.status === "failed");
  const groupStatus: ToolStatus = anyRunning ? "running" : anyFailed ? "failed" : "completed";
  const verb = anyRunning ? "Reading" : "Read";
  const heading = fitToWidth(
    `${claudeDot(theme, groupStatus)} ${theme.bold(fgRgb(CLAUDE_RGB.brightWhite, `${verb} ${plural(members.length, "file", "files")}`, theme, "text"))}${expanded || anyRunning ? "" : hint}`,
    safeWidth,
  );
  const out = [heading];

  for (let index = 0; index < members.length; index++) {
    const row = members[index]!;
    const sourceKey = readSourceKey(row);
    const first = index === 0;
    const key = `crg\0${sourceKey}\0${row.path}\0${first ? 1 : 0}\0${expanded ? 1 : 0}\0${safeWidth}\0${themeKey}`;
    const lines = cachedReadLayout(row, key, () => renderGroupedRead(row, sourceKey, first, expanded, theme, safeWidth));
    for (let j = 0; j < lines.length; j++) {
      out.push(lines[j]!);
    }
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

interface BashAnalysisCache {
  rawPrefix: string;
  prefixLines?: string[];
  outputRevision: number;
  contentRef: BashMember["content"];
  singleText: string | undefined;
  detailsRef: BashMember["details"];
  status: BashMember["status"];
  result?: AnalyzedClaudeBash;
}

const bashAnalysisByMember = new WeakMap<BashMember, BashAnalysisCache>();

interface BashRenderAuxCache {
  collapsedWidth: number;
  collapsedCounts: Map<string, number>;
  expandedWidth: number;
  expandedThemeKey: string;
  expandedRows: Map<string, string | string[]>;
}

const MAX_BASH_AUX_CACHE_ENTRIES = 2048;
const bashRenderAuxByMember = new WeakMap<BashMember, BashRenderAuxCache>();

function getBashRenderAuxCache(member: BashMember): BashRenderAuxCache {
  let aux = bashRenderAuxByMember.get(member);
  if (aux === undefined) {
    aux = {
      collapsedWidth: -1,
      collapsedCounts: new Map(),
      expandedWidth: -1,
      expandedThemeKey: "",
      expandedRows: new Map(),
    };
    bashRenderAuxByMember.set(member, aux);
  }
  return aux;
}

/** Extract cleaned lines for a BashMember, using incremental prefix cleaning on growing single-block streams. */
function extractCleanedBashLines(member: BashMember, state: BashAnalysisCache): { lines: string[]; singleText: string | undefined } {
  const content = member.content;
  if (!content || content.length === 0) {
    state.rawPrefix = "";
    state.prefixLines = undefined;
    return { lines: [], singleText: undefined };
  }

  // Common single-text-block fast path with incremental prefix cleaning & line accumulation.
  if (content.length === 1 && content[0]!.type === "text") {
    const rawText = content[0]!.text ?? "";
    if (rawText.length === 0) {
      state.rawPrefix = "";
      state.prefixLines = undefined;
      return { lines: [], singleText: rawText };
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
      const suffixLines = cleanedSuffix.split("\n");
      const totalLen = prevPrefixLines.length + suffixLines.length;
      const lines = new Array<string>(totalLen);
      for (let i = 0; i < prevPrefixLines.length; i++) lines[i] = prevPrefixLines[i]!;
      for (let i = 0; i < suffixLines.length; i++) lines[prevPrefixLines.length + i] = suffixLines[i]!;

      if (suffixCache.rawPrefix.length > 0 && suffixCache.cleanedPrefix.length > 0) {
        state.rawPrefix = rawText.slice(0, prevRawPrefix.length + suffixCache.rawPrefix.length);
        const committed = suffixCache.cleanedPrefix.slice(0, -1).split("\n");
        for (let i = 0; i < committed.length; i++) {
          prevPrefixLines.push(committed[i]!);
        }
      }
      return { lines, singleText: rawText };
    }

    const { cleaned, cache } = cleanTerminalTextIncremental(rawText);
    state.rawPrefix = cache.rawPrefix;
    if (cleaned.length === 0) {
      state.prefixLines = undefined;
      return { lines: [], singleText: rawText };
    }
    const lines = cleaned.split("\n");
    if (cache.cleanedPrefix.length > 0) {
      state.prefixLines = cache.cleanedPrefix.slice(0, -1).split("\n");
    } else {
      state.prefixLines = undefined;
    }
    return { lines, singleText: rawText };
  }

  // Multi-block content fallback.
  state.rawPrefix = "";
  state.prefixLines = undefined;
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
  return { lines: raw ? raw.split("\n") : [], singleText: undefined };
}

/** Split a Bash result into body rows, the trailing status line and the truncation warning. */
export function analyzeClaudeBash(member: BashMember): AnalyzedClaudeBash {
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
      outputRevision: -1,
      contentRef: undefined,
      singleText: undefined,
      detailsRef: undefined,
      status: member.status,
    };
    bashAnalysisByMember.set(member, state);
  }

  const { lines, singleText } = extractCleanedBashLines(member, state);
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

  let warning: string | undefined;
  const details = member.details as { fullOutputPath?: string; fullOutputError?: string; truncation?: { truncated?: boolean } } | undefined;
  if (typeof details?.fullOutputPath === "string" && details.fullOutputPath.trim()) {
    warning = `Truncated capture · ${clean(details.fullOutputPath).trim()}`;
  } else if (typeof details?.fullOutputError === "string" && details.fullOutputError.trim()) {
    warning = `Truncated capture · Could not save the full output: ${clean(details.fullOutputError).trim()}`;
  } else if (details?.truncation?.truncated) {
    warning = "Truncated capture · full output unavailable";
  }

  if (warning && bodyEnd > 0 && lines[bodyEnd - 1]!.startsWith("[Showing ")) {
    bodyEnd--;
  }
  const emptySentinel = !errorLine && member.status === "completed" && bodyEnd === 1 && lines[0] === "(no output)";
  const body = emptySentinel ? [] : normalizeBashBody(lines, bodyEnd);
  const result: AnalyzedClaudeBash = { body, errorLine, warning };

  state.outputRevision = member.outputRevision;
  state.contentRef = content;
  state.singleText = singleText;
  state.detailsRef = member.details;
  state.status = member.status;
  state.result = result;
  return result;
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

function countBashVisualRows(line: string, width: number): number {
  const len = line.length;
  if (len === 0) return 1;
  if (len <= width && isPrintableAscii(line)) return 1;
  return countWrappedSingleLineFast(line, width);
}

/** Collapsed rows chosen exactly as from `body.flatMap(l => wrapTextWithAnsi(l, width))`, without materializing hidden rows. */
function collapsedBashRows(
  body: readonly string[],
  width: number,
  expandKeys: string,
  countCache?: Map<string, number>,
): Array<{ text: string; color: BashRowColor }> {
  const bodyLen = body.length;
  let total = 0;
  if (countCache) {
    for (let i = 0; i < bodyLen; i++) {
      const line = body[i]!;
      let count = countCache.get(line);
      if (count === undefined) {
        count = countBashVisualRows(line, width);
        if (countCache.size >= MAX_BASH_AUX_CACHE_ENTRIES) countCache.clear();
        countCache.set(line, count);
      }
      total += count;
    }
  } else {
    for (let i = 0; i < bodyLen; i++) {
      total += countBashVisualRows(body[i]!, width);
    }
  }

  if (total <= BASH_COLLAPSE_LIMIT) {
    const rows: Array<{ text: string; color: BashRowColor }> = [];
    for (let i = 0; i < bodyLen; i++) {
      const line = body[i]!;
      if (line.length === 0 || (line.length <= width && isPrintableAscii(line))) {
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
    if (line.length === 0 || (line.length <= width && isPrintableAscii(line))) {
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
    if (line.length === 0 || (line.length <= width && isPrintableAscii(line))) {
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
): string {
  const painted = `${lead}${theme.fg(color, text)}`;
  if (canSkipFit && (text.length === 0 || (text.length <= contentWidth && isPrintableAscii(text)))) {
    return painted;
  }
  return fitToWidth(painted, safeWidth, { ellipsis: "…" });
}

function renderClaudeBashMember(
  member: BashMember,
  expanded: boolean,
  theme: Theme,
  safeWidth: number,
  expandKeys: string,
  themeKey: string,
): string[] {
  const out: string[] = [];
  const { body, errorLine, warning } = analyzeClaudeBash(member);
  const status: ToolStatus = errorLine?.color === "warning" ? "interrupted" : member.status;
  const cmd = cleanSingleLinePath(member.command || "…");
  out.push(claudeCallHeading(theme, status, "Bash", cmd, safeWidth));

  const contentWidth = Math.max(1, safeWidth - CONT_INDENT.length);
  // When safeWidth >= 6, `lead` is 5 cols and `contentWidth === safeWidth - 5`, so any
  // printable ASCII segment with `length <= contentWidth` already fits within `safeWidth`.
  const canSkipFit = safeWidth >= CONT_INDENT.length + 1;
  const dimConnector = theme.fg("dim", CONNECTOR);
  const dimIndent = theme.fg("dim", CONT_INDENT);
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
    }
    const rowCache = aux.expandedRows;

    // Render line 0 with connector on its first visual row.
    const firstLine = body[0]!;
    if (firstLine.length === 0 || (firstLine.length <= contentWidth && isPrintableAscii(firstLine))) {
      const painted = `${dimConnector}${theme.fg("toolOutput", firstLine)}`;
      out.push(canSkipFit ? painted : fitToWidth(painted, safeWidth, { ellipsis: "…" }));
      rowIndex = 1;
    } else {
      const wrapped = wrapSingleLineFast(firstLine, contentWidth);
      for (let j = 0; j < wrapped.length; j++) {
        out.push(formatBashRow(j === 0 ? dimConnector : dimIndent, "toolOutput", wrapped[j]!, theme, safeWidth, contentWidth, canSkipFit));
        rowIndex++;
      }
    }

    // Continuation lines (index >= 1) reuse cached rendered rows across streaming chunks and duplicate lines.
    for (let i = 1; i < body.length; i++) {
      const line = body[i]!;
      const cached = rowCache.get(line);
      if (cached !== undefined) {
        if (typeof cached === "string") {
          out.push(cached);
          rowIndex++;
        } else {
          for (let j = 0; j < cached.length; j++) out.push(cached[j]!);
          rowIndex += cached.length;
        }
        continue;
      }

      if (line.length === 0 || (line.length <= contentWidth && isPrintableAscii(line))) {
        const painted = `${dimIndent}${theme.fg("toolOutput", line)}`;
        const row = canSkipFit ? painted : fitToWidth(painted, safeWidth, { ellipsis: "…" });
        if (rowCache.size >= MAX_BASH_AUX_CACHE_ENTRIES) rowCache.clear();
        rowCache.set(line, row);
        out.push(row);
        rowIndex++;
      } else {
        const wrapped = wrapSingleLineFast(line, contentWidth);
        if (wrapped.length === 1) {
          const row = formatBashRow(dimIndent, "toolOutput", wrapped[0]!, theme, safeWidth, contentWidth, canSkipFit);
          if (rowCache.size >= MAX_BASH_AUX_CACHE_ENTRIES) rowCache.clear();
          rowCache.set(line, row);
          out.push(row);
          rowIndex++;
        } else {
          const rendered = new Array<string>(wrapped.length);
          for (let j = 0; j < wrapped.length; j++) {
            const row = formatBashRow(dimIndent, "toolOutput", wrapped[j]!, theme, safeWidth, contentWidth, canSkipFit);
            rendered[j] = row;
            out.push(row);
          }
          if (rowCache.size >= MAX_BASH_AUX_CACHE_ENTRIES) rowCache.clear();
          rowCache.set(line, rendered);
          rowIndex += wrapped.length;
        }
      }
    }
  } else {
    if (aux.collapsedWidth !== contentWidth) {
      aux.collapsedWidth = contentWidth;
      aux.collapsedCounts.clear();
    }
    const rows = collapsedBashRows(body, contentWidth, expandKeys, aux.collapsedCounts);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      out.push(formatBashRow(rowIndex === 0 ? dimConnector : dimIndent, row.color, row.text, theme, safeWidth, contentWidth, canSkipFit));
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

export function renderClaudeBashGroup(
  group: BashGroup,
  expanded: boolean,
  theme: Theme,
  availableWidth: number,
  expandKeys: string,
): string[] {
  const safeWidth = normalizeWidth(availableWidth);
  if (!safeWidth) return [];
  const out: string[] = [];
  let themeKey: string | undefined;

  for (let i = 0; i < group.members.length; i++) {
    const member = group.members[i]!;
    if (member.status === "pending") continue;
    if (out.length) out.push("");

    const cache = member.cache;
    themeKey ??= bashThemeKey(theme);
    const resolvedThemeKey = themeKey;
    const memberId = cache.identity(member);
    const contentId = member.content ? cache.identity(member.content) : -1;
    const detailsId = member.details ? cache.identity(member.details) : -1;
    const key = `cb\0${memberId}\0${member.outputRevision}\0${contentId}\0${detailsId}\0${member.status}\0${member.commandRevision}\0${expanded ? 1 : 0}\0${safeWidth}\0${expandKeys}\0${resolvedThemeKey}`;
    const compute = () => renderClaudeBashMember(member, expanded, theme, safeWidth, expandKeys, resolvedThemeKey);
    const lines = cache.linesForRevision
      ? cache.linesForRevision(`claude-bash\0${memberId}`, member.outputRevision, key, compute)
      : cache.lines(key, compute);
    for (let j = 0; j < lines.length; j++) out.push(lines[j]!);
  }
  return out;
}

// ============================================================================
// Claude Code Update(path) / Write(path) Diff Rendering
// ============================================================================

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
  return fitToWidth(`${theme.fg("dim", CONNECTOR)}${theme.fg("muted", summary)}`, width, { ellipsis: "…" });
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

  const codeFg = theme.getFgAnsi("toolDiffContext");
  const blankNum = lineNumberWidth > 0 ? " ".repeat(lineNumberWidth) : "";
  let language: string | undefined | null = null;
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
    let highlighted = highlightedLines?.[index] ?? line.highlightedText;
    if (highlighted === undefined) {
      if (language === null) language = getLanguageFromPath(path);
      highlighted = language
        ? (highlightCode(line.text.slice(0, 2048), language)[0] ?? line.text)
        : line.text;
    }
    const coloredCode = paintForeground(highlighted, codeFg);

    if (pureWriteStyle) {
      out[index] = fitToWidth(`${CONT_INDENT}${gutter}  ${coloredCode}`, safeWidth, { ellipsis: "…" });
      continue;
    }

    if (line.kind === "added") {
      addedSign ??= theme.fg("success", "+");
      addedBg ??= theme.getBgAnsi("toolSuccessBg");
      const row = fitToWidth(`${CONT_INDENT}${gutter} ${addedSign}  ${coloredCode}`, safeWidth, {
        ellipsis: "…",
        pad: true,
      });
      out[index] = paintFittedBackground(row, addedBg);
    } else if (line.kind === "removed") {
      removedSign ??= theme.fg("error", "-");
      removedBg ??= theme.getBgAnsi("toolErrorBg");
      const body = `${ANSI_DIM}${coloredCode}${ANSI_INTENSITY_RESET}`;
      const row = fitToWidth(`${CONT_INDENT}${gutter} ${removedSign}  ${body}`, safeWidth, {
        ellipsis: "…",
        pad: true,
      });
      out[index] = paintFittedBackground(row, removedBg, ANSI_DIM);
    } else {
      out[index] = fitToWidth(`${CONT_INDENT}${gutter}    ${coloredCode}`, safeWidth, { ellipsis: "…" });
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
  return fitToWidth(`${theme.fg("dim", CONNECTOR)}${theme.fg(color, text)}`, width, { ellipsis: "…" });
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
            fitToWidth(`${isFirst ? dimLead : dimIndent}${theme.fg("error", segment)}`, inner, { ellipsis: "…" }),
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
          out.push(...wrapExpandedLines(parsed.bodyLines, contentWidth, (segment) =>
            fitToWidth(`${indent}${theme.fg("toolOutput", segment)}`, inner, { ellipsis: "…" }),
          ));
        }
        for (let i = 0; i < allNotices.length; i++) {
          for (const wrapped of wrapTextWithAnsiFast(allNotices[i]!, contentWidth)) {
            out.push(fitToWidth(`${indent}${theme.fg("warning", wrapped)}`, inner, { ellipsis: "…" }));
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
