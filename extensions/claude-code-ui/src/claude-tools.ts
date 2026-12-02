import { basename, dirname } from "node:path";
import {
  getLanguageFromPath,
  highlightCode,
  type ExtensionAPI,
  type KeybindingsManager,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";

import type { BashGroup, BashMember } from "../../../shared/ui/bash-groups.js";
import {
  cleanInlineText,
  cleanTerminalText as clean,
  extractResultText,
  parseExploreOutput,
  resolveExploreCallStatus,
  wrapExpandedLines,
  type ExploreToolKind,
  type ParsedExploreOutput,
} from "../../../shared/ui/explore-output.js";
import { hostKeybindingHints, type HostKeybindingHints } from "../../../shared/ui/keybinding-hints.js";
import {
  fitToWidth,
  normalizeOutputPad,
  normalizeWidth,
  padOutputLines,
  paintFittedBackground,
  paintForeground,
  resolveOutputPad,
} from "../../../shared/ui/layout.js";
import type { ReadMember, ReadRow } from "../../../shared/ui/read-groups.js";
import { ResponsiveLinesComponent } from "../../../shared/ui/responsive-lines.js";
import { fileFailureStatus, toolStatusColor, type ToolStatus } from "../../../shared/ui/tool-status.js";
import type { DisplayDiffLine, SourceLineCount } from "../../../shared/ui/native-tools.js";
import { getEditSyntaxFingerprint } from "../../../shared/ui/syntax-palette.js";
import { CLAUDE_RGB, fgRgb } from "./claude-palette.js";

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
  const room = Math.max(4, width - visibleWidth(prefix) - visibleWidth(close));
  return fitToWidth(
    `${prefix}${theme.fg("text", fitToWidth(argText, room, { ellipsis: "…" }))}${close}`,
    width,
    { ellipsis: "…" },
  );
}

// ============================================================================
// Claude Code Read(path) / Read N files
// ============================================================================

function readSourceLines(member: ReadRow): { lines: string[]; notice: string; lineCount: number } {
  const text = (member.content ?? []).filter(b => b.type === "text").map(b => b.text ?? "").join("\n");
  if (member.status === "failed") {
    return { lines: text ? text.split("\n") : [], notice: "", lineCount: 0 };
  }
  let body = text;
  let notice = "";
  let explicitCount: number | undefined;
  const truncation = member.details?.truncation;
  if (truncation?.truncated) {
    if (truncation.firstLineExceedsLimit) {
      return { lines: [], notice: text, lineCount: 0 };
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
      const match = candidate.match(/^\[\d+ more lines in file\. Use offset=(\d+) to continue\.\]$/u);
      if (match && Number(match[1]) === (member.offset ?? 1) + member.limit) {
        body = text.slice(0, footer);
        notice = candidate;
        explicitCount = member.limit;
      }
    }
  }
  const lines = body ? body.split("\n") : [];
  if (lines.at(-1) === "") lines.pop();
  return { lines, notice, lineCount: explicitCount ?? lines.length };
}

function readImageWarning(member: ReadRow): string {
  const raw = typeof member.details?.imageUnsupportedByModel === "string"
    ? clean(member.details.imageUnsupportedByModel).replace(/\n/gu, " ").trim()
    : "";
  return raw ? `[${raw} does not support images; it saw a placeholder instead]` : "";
}

const READ_THEME_TOKENS = ["accent", "success", "error", "warning", "text", "dim", "muted", "toolOutput"] as const;

interface CachedReadSource {
  readonly total: number;
  readonly notice: string;
  readonly lineCount: number;
  first(): string | undefined;
  head(count: number): string[];
}

/** Every field `readSourceLines` reads; the revision covers in-place record updates. */
function readSourceKey(row: ReadRow): string {
  const cache = row.cache;
  return [
    "claude-read-source",
    cache.identity(row),
    row.revision,
    row.status,
    row.offset,
    row.limit,
    row.content ? cache.identity(row.content) : -1,
    row.details ? cache.identity(row.details) : -1,
  ].join("\0");
}

function cachedReadSource(row: ReadRow, sourceKey: string): CachedReadSource {
  // Packed as [notice, lineCount, ...lines] so one budgeted entry holds the whole split body.
  const packed = row.cache.lines(sourceKey, () => {
    const { lines, notice, lineCount } = readSourceLines(row);
    return [notice, String(lineCount), ...lines];
  });
  return {
    total: Math.max(0, packed.length - 2),
    notice: packed[0] ?? "",
    lineCount: Number(packed[1] ?? 0),
    first: () => packed[2],
    head: count => packed.slice(2, 2 + Math.max(0, count)),
  };
}

const EMPTY_READ_SOURCE: CachedReadSource = { total: 0, notice: "", lineCount: 0, first: () => undefined, head: () => [] };

function readThemeKey(theme: Theme): string {
  return [
    theme.getColorMode(),
    theme.bold("x"),
    ...READ_THEME_TOKENS.map(token => theme.fg(token, "x")),
    theme.getFgAnsi("toolDiffContext"),
  ].join("\0");
}

/** Languages observed returning real syntax tokens from `highlightCode` (Pi loads non-eager grammars asynchronously). */
const readyReadLanguages = new Set<string>();

function computeHighlightedReadLines(
  shown: readonly string[],
  language: string,
  theme: Theme,
): { lines: string[]; anyColored: boolean } {
  let anyColored = false;
  const lines = shown.map(line => {
    const sanitized = clean(line);
    const clipped = sanitized.slice(0, 1024);
    const highlighted = highlightCode(clipped, language)[0] ?? sanitized;
    if (!anyColored && clipped.trim().length > 0 && highlighted !== theme.fg("mdCodeBlock", clipped)) {
      anyColored = true;
    }
    return highlighted;
  });
  return { lines, anyColored };
}

function highlightedReadLines(
  row: ReadRow,
  sourceKey: string,
  shown: readonly string[],
  language: string,
  theme: Theme,
  syntaxFingerprint: string,
): string[] {
  const key = [sourceKey, "highlight", language, shown.length, syntaxFingerprint].join("\0");
  return row.cache.lines(key, () => computeHighlightedReadLines(shown, language, theme).lines);
}

function cachedReadLayout(row: ReadRow, key: string, compute: () => string[]): string[] {
  const cache = row.cache;
  return cache.linesForRevision
    ? cache.linesForRevision(`claude-read\0${cache.identity(row)}`, row.revision, key, compute)
    : cache.lines(key, compute);
}

function renderSingleRead(
  row: ReadRow,
  sourceKey: string,
  expanded: boolean,
  theme: Theme,
  safeWidth: number,
  hint: string,
  syntaxFingerprint: string,
  precomputedCode?: readonly string[],
): string[] {
  const path = clean(row.path).replace(/\n/gu, " ");
  const pending = row.status === "pending" || row.status === "running";
  const failed = row.status === "failed";
  const status: ToolStatus = failed ? fileFailureStatus(row.content) : row.status;
  const image = row.content?.some(b => b.type === "image");
  const source = pending ? EMPTY_READ_SOURCE : cachedReadSource(row, sourceKey);
  const { notice, lineCount } = source;
  const out: string[] = [claudeCallHeading(theme, status, "Read", path || "(unknown)", safeWidth)];

  if (pending) {
    out.push(fitToWidth(`${theme.fg("dim", CONNECTOR)}${theme.fg("dim", "Reading…")}`, safeWidth));
    return out;
  }
  if (failed) {
    const err = clean(source.first() ?? "Read failed");
    out.push(fitToWidth(`${theme.fg("dim", CONNECTOR)}${theme.fg(toolStatusColor(status), err)}`, safeWidth, { ellipsis: "…" }));
    return out;
  }
  let summary = image ? "Image loaded" : `Read ${plural(lineCount, "line", "lines")}`;
  if (!image && lineCount > 0 && (row.offset !== undefined || row.limit !== undefined)) {
    summary = `L${row.offset ?? 1}–${(row.offset ?? 1) + lineCount - 1} · ${summary}`;
  }
  if (row.details?.truncation?.truncated) summary += " · truncated";
  out.push(fitToWidth(`${theme.fg("dim", CONNECTOR)}${theme.fg("muted", summary)}${expanded || image ? "" : hint}`, safeWidth));

  if (expanded && source.total > 0) {
    const shown = source.head(EXPANDED_READ_LINES);
    const numW = String((row.offset ?? 1) + shown.length - 1).length;
    const language = getLanguageFromPath(path);
    const code = precomputedCode ?? (language
      ? highlightedReadLines(row, sourceKey, shown, language, theme, syntaxFingerprint)
      : shown.map(line => clean(line)));
    const contextAnsi = theme.getFgAnsi("toolDiffContext");
    code.forEach((line, idx) => {
      const num = String((row.offset ?? 1) + idx).padStart(numW);
      out.push(fitToWidth(`${CONT_INDENT}${theme.fg("dim", `${num}  `)}${paintForeground(line, contextAnsi)}`, safeWidth, { ellipsis: "…" }));
    });
    if (lineCount > shown.length) {
      out.push(fitToWidth(`${CONT_INDENT}${theme.fg("dim", `… +${lineCount - shown.length} lines`)}`, safeWidth));
    }
  }
  if (notice && (expanded || row.details?.truncation?.firstLineExceedsLimit)) {
    const contentWidth = Math.max(1, safeWidth - CONT_INDENT.length);
    for (const wrapped of wrapTextWithAnsi(clean(notice), contentWidth)) {
      out.push(fitToWidth(`${CONT_INDENT}${theme.fg("dim", wrapped)}`, safeWidth, { ellipsis: "…" }));
    }
  }
  const imageWarning = readImageWarning(row);
  if (imageWarning) {
    const contentWidth = Math.max(1, safeWidth - CONT_INDENT.length);
    for (const wrapped of wrapTextWithAnsi(imageWarning, contentWidth)) {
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
  const path = clean(row.path).replace(/\n/gu, " ");
  const dir = dirname(path) === "." ? "" : `${dirname(path)}/`;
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
  } else if (expanded && !pending && source.total > 0) {
    const shown = source.head(12);
    const numW = String((row.offset ?? 1) + shown.length - 1).length;
    shown.forEach((line, i) => {
      const num = String((row.offset ?? 1) + i).padStart(numW);
      out.push(fitToWidth(`${CONT_INDENT}  ${theme.fg("dim", `${num}  `)}${theme.fg("toolOutput", clean(line))}`, safeWidth, { ellipsis: "…" }));
    });
    if (lineCount > shown.length) {
      out.push(fitToWidth(`${CONT_INDENT}  ${theme.fg("dim", `… +${lineCount - shown.length} lines`)}`, safeWidth));
    }
  }
  if (!pending && !failed && notice && (expanded || row.details?.truncation?.firstLineExceedsLimit)) {
    const contentWidth = Math.max(1, safeWidth - CONT_INDENT.length - 2);
    for (const wrapped of wrapTextWithAnsi(clean(notice), contentWidth)) {
      out.push(fitToWidth(`${CONT_INDENT}  ${theme.fg("dim", wrapped)}`, safeWidth, { ellipsis: "…" }));
    }
  }
  const imageWarning = !pending && !failed ? readImageWarning(row) : "";
  if (imageWarning) {
    const contentWidth = Math.max(1, safeWidth - CONT_INDENT.length - 2);
    for (const wrapped of wrapTextWithAnsi(imageWarning, contentWidth)) {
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
  const hint = expandKeys ? theme.fg("dim", ` (${expandKeys} to expand)`) : "";
  const themeKey = readThemeKey(theme);

  if (members.length === 1) {
    const row = members[0]!;
    const sourceKey = readSourceKey(row);
    // Highlighting only happens in the expanded single-file view.
    const syntaxFingerprint = expanded ? getEditSyntaxFingerprint(theme) : "";
    const key = ["claude-read-single", sourceKey, row.path, expanded, safeWidth, expandKeys, themeKey, syntaxFingerprint].join("\0");
    if (expanded && row.status !== "pending" && row.status !== "running" && row.status !== "failed") {
      const language = getLanguageFromPath(clean(row.path).replace(/\n/gu, " "));
      if (language && !readyReadLanguages.has(language)) {
        const source = cachedReadSource(row, sourceKey);
        if (source.total > 0) {
          const shown = source.head(EXPANDED_READ_LINES);
          const { lines: highlighted, anyColored } = computeHighlightedReadLines(shown, language, theme);
          if (!anyColored) {
            // Grammar may still be loading asynchronously; render without caching the plain fallback.
            return renderSingleRead(row, sourceKey, expanded, theme, safeWidth, hint, syntaxFingerprint, highlighted);
          }
          readyReadLanguages.add(language);
          const hlKey = [sourceKey, "highlight", language, shown.length, syntaxFingerprint].join("\0");
          row.cache.lines(hlKey, () => highlighted);
          return cachedReadLayout(row, key, () =>
            renderSingleRead(row, sourceKey, expanded, theme, safeWidth, hint, syntaxFingerprint, highlighted),
          ).slice();
        }
      }
    }
    return cachedReadLayout(row, key, () => renderSingleRead(row, sourceKey, expanded, theme, safeWidth, hint, syntaxFingerprint)).slice();
  }

  const anyRunning = members.some(m => m.status === "pending" || m.status === "running");
  const anyFailed = members.some(m => m.status === "failed");
  const groupStatus: ToolStatus = anyRunning ? "running" : anyFailed ? "failed" : "completed";
  const verb = anyRunning ? "Reading" : "Read";
  const heading = fitToWidth(
    `${claudeDot(theme, groupStatus)} ${theme.bold(fgRgb(CLAUDE_RGB.brightWhite, `${verb} ${plural(members.length, "file", "files")}`, theme, "text"))}${expanded || anyRunning ? "" : hint}`,
    safeWidth,
  );
  const out = [heading];

  members.forEach((row, index) => {
    const sourceKey = readSourceKey(row);
    const first = index === 0;
    const key = ["claude-read-grouped", sourceKey, row.path, first, expanded, safeWidth, themeKey].join("\0");
    for (const line of cachedReadLayout(row, key, () => renderGroupedRead(row, sourceKey, first, expanded, theme, safeWidth))) {
      out.push(line);
    }
  });

  return out;
}

// ============================================================================
// Claude Code Bash(command)
// ============================================================================

function trimBlankEdges(lines: readonly string[]): readonly string[] {
  let first = 0;
  let last = lines.length;
  while (first < last && !lines[first]!.trim()) first++;
  while (last > first && !lines[last - 1]!.trim()) last--;
  return lines.slice(first, last);
}

function collapseBlankRuns(lines: readonly string[]): string[] {
  return lines.filter((line, index) => line.trim() || lines[index - 1]?.trim());
}

function dedent(lines: readonly string[]): string[] {
  let shared = Infinity;
  for (const line of lines) if (line.trim()) shared = Math.min(shared, line.length - line.trimStart().length);
  return shared > 0 && Number.isFinite(shared) ? lines.map(line => line.slice(shared)) : [...lines];
}

/** Split a Bash result into body rows, the trailing status line and the truncation warning. */
export function analyzeClaudeBash(member: BashMember): {
  body: string[];
  errorLine?: { text: string; color: "error" | "warning" };
  warning?: string;
} {
  const raw = (member.content ?? []).filter(b => b.type === "text").map(b => clean(b.text ?? "")).join("\n");
  const lines = raw ? raw.split("\n") : [];
  let bodyEnd = lines.length;
  let errorLine: { text: string; color: "error" | "warning" } | undefined;

  if (member.status === "failed" && lines.length > 0) {
    const last = lines.at(-1) ?? "";
    const hasBlankBefore = lines.length === 1 || lines.at(-2) === "";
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

  const sliced = lines.slice(0, bodyEnd);
  if (warning && sliced.length > 0 && sliced.at(-1)?.startsWith("[Showing ")) {
    sliced.pop();
  }
  const emptySentinel = !errorLine && member.status === "completed" && sliced.length === 1 && sliced[0] === "(no output)";
  const body = emptySentinel ? [] : dedent(collapseBlankRuns(trimBlankEdges(sliced)));
  return { body, errorLine, warning };
}

const PRINTABLE_ASCII_RE = /^[\x20-\x7e]*$/u;
const NON_SPACE_ASCII_RE = /^[\x21-\x7e]+$/u;
const BASH_COLLAPSE_LIMIT = BASH_HEAD + BASH_TAIL + 1;
/** Every theme token a Bash member can paint: heading dot/name/args, body rows, error line and warning. */
const BASH_THEME_TOKENS = ["accent", "success", "error", "warning", "text", "dim", "muted", "toolOutput"] as const;

type BashRowColor = "toolOutput" | "dim" | "error" | "warning";

/**
 * Visual rows of one physical line, equal to `wrapTextWithAnsi(line, width)`.
 * Non-space printable ASCII wider than `width` is hard-broken into exact `width`-column chunks,
 * so rows are addressed by index without wrapping the whole line.
 */
class WrappedLine {
  private wrapped?: string[];
  private readonly chunked: boolean;
  readonly count: number;

  constructor(private readonly line: string, private readonly width: number) {
    if (!line || (line.length <= width && PRINTABLE_ASCII_RE.test(line))) {
      this.chunked = false;
      this.count = 1;
    } else if (NON_SPACE_ASCII_RE.test(line)) {
      this.chunked = true;
      this.count = Math.ceil(line.length / width);
    } else {
      this.chunked = false;
      this.wrapped = wrapTextWithAnsi(line, width);
      this.count = this.wrapped.length;
    }
  }

  row(index: number): string {
    if (this.chunked) return this.line.slice(index * this.width, (index + 1) * this.width);
    return this.wrapped ? this.wrapped[index]! : this.line;
  }
}

/** Collapsed rows chosen exactly as from `body.flatMap(l => wrapTextWithAnsi(l, width))`, without materializing hidden rows. */
function collapsedBashRows(body: readonly string[], width: number, expandKeys: string): Array<{ text: string; color: BashRowColor }> {
  const lines = body.map(line => new WrappedLine(line, width));
  let total = 0;
  for (const line of lines) total += line.count;
  const output = (text: string) => ({ text, color: "toolOutput" as const });
  if (total <= BASH_COLLAPSE_LIMIT) {
    const rows: Array<{ text: string; color: BashRowColor }> = [];
    for (const line of lines) for (let index = 0; index < line.count; index++) rows.push(output(line.row(index)));
    return rows;
  }
  const head: string[] = [];
  for (let at = 0; at < lines.length && head.length < BASH_HEAD; at++) {
    const line = lines[at]!;
    for (let index = 0; index < line.count && head.length < BASH_HEAD; index++) head.push(line.row(index));
  }
  const tail: string[] = [];
  for (let at = lines.length - 1; at >= 0 && tail.length < BASH_TAIL; at--) {
    const line = lines[at]!;
    for (let index = line.count - 1; index >= 0 && tail.length < BASH_TAIL; index--) tail.unshift(line.row(index));
  }
  const hidden = total - head.length - tail.length;
  return [
    ...head.map(output),
    { text: `… +${hidden} lines${expandKeys ? ` (${expandKeys} to expand)` : ""}`, color: "dim" },
    ...tail.map(output),
  ];
}

function renderClaudeBashMember(
  member: BashMember,
  expanded: boolean,
  theme: Theme,
  safeWidth: number,
  expandKeys: string,
): string[] {
  const out: string[] = [];
  const { body, errorLine, warning } = analyzeClaudeBash(member);
  const status: ToolStatus = errorLine?.color === "warning" ? "interrupted" : member.status;
  const cmd = clean(member.command || "…").replace(/\n/gu, " ");
  out.push(claudeCallHeading(theme, status, "Bash", cmd, safeWidth));

  const contentWidth = Math.max(1, safeWidth - CONT_INDENT.length);
  let rows: Array<{ text: string; color: BashRowColor }>;

  if (!body.length) {
    rows = [{ text: member.status === "running" ? "Running…" : "(No output)", color: "dim" }];
  } else if (expanded) {
    rows = body.flatMap(l => wrapTextWithAnsi(l, contentWidth)).map(text => ({ text, color: "toolOutput" }));
  } else {
    rows = collapsedBashRows(body, contentWidth, expandKeys);
  }

  if (errorLine) rows.push({ text: errorLine.text, color: errorLine.color });

  rows.forEach((row, idx) => {
    const lead = idx === 0 ? CONNECTOR : CONT_INDENT;
    out.push(fitToWidth(`${theme.fg("dim", lead)}${theme.fg(row.color, row.text)}`, safeWidth, { ellipsis: "…" }));
  });
  if (warning) {
    for (const wrapped of wrapTextWithAnsi(warning, contentWidth)) {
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

  for (const member of group.members) {
    if (member.status === "pending") continue;
    if (out.length) out.push("");

    const cache = member.cache;
    themeKey ??= [theme.getColorMode(), theme.bold("x"), ...BASH_THEME_TOKENS.map(token => theme.fg(token, "x"))].join("\0");
    const key = [
      "claude-bash",
      cache.identity(member),
      member.outputRevision,
      member.content ? cache.identity(member.content) : -1,
      member.details ? cache.identity(member.details) : -1,
      member.status,
      member.command,
      expanded,
      safeWidth,
      expandKeys,
      themeKey,
    ].join("\0");
    const compute = () => renderClaudeBashMember(member, expanded, theme, safeWidth, expandKeys);
    const lines = cache.linesForRevision
      ? cache.linesForRevision(`claude-bash\0${cache.identity(member)}`, member.outputRevision, key, compute)
      : cache.lines(key, compute);
    for (const line of lines) out.push(line);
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
  if (!safeWidth) return [];
  const language = getLanguageFromPath(path);
  const codeFg = theme.getFgAnsi("toolDiffContext");

  return lines.map((line, index) => {
    if (line.kind === "hunk") {
      return fitToWidth(`${CONT_INDENT}${theme.fg("dim", "⋮")}`, safeWidth);
    }
    const num = line.lineNumber === undefined ? " ".repeat(lineNumberWidth) : String(line.lineNumber).padStart(lineNumberWidth);
    const gutter = `${ANSI_DIM}${ANSI_DEFAULT_FOREGROUND}${num}${ANSI_INTENSITY_RESET}`;
    const highlighted = highlightedLines?.[index] ?? line.highlightedText ?? (language
      ? (highlightCode(line.text.slice(0, 2048), language)[0] ?? line.text)
      : line.text);
    const coloredCode = paintForeground(highlighted, codeFg);

    if (pureWriteStyle) {
      return fitToWidth(`${CONT_INDENT}${gutter}  ${coloredCode}`, safeWidth, { ellipsis: "…" });
    }

    const sign = line.kind === "added"
      ? theme.fg("success", "+")
      : line.kind === "removed"
        ? theme.fg("error", "-")
        : " ";
    const body = line.kind === "removed" ? `${ANSI_DIM}${coloredCode}${ANSI_INTENSITY_RESET}` : coloredCode;
    const needsBg = line.kind === "added" || line.kind === "removed";
    const row = fitToWidth(`${CONT_INDENT}${gutter} ${sign}  ${body}`, safeWidth, {
      ellipsis: "…",
      pad: needsBg,
    });
    if (line.kind === "added") return paintFittedBackground(row, theme.getBgAnsi("toolSuccessBg"));
    if (line.kind === "removed") return paintFittedBackground(row, theme.getBgAnsi("toolErrorBg"), ANSI_DIM);
    return row;
  });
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

function resolveExpandKeys(getKeybindings: () => Pick<KeybindingsManager, "getKeys"> | undefined, context: object): string {
  return hostKeybindingHints(context as Partial<HostKeybindingHints>, getKeybindings()).keyText("app.tools.expand");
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

/** Style grep/find/ls dynamically based on the active theme so mounted cards switch cleanly both ways. */
export function registerClaudeGenericToolRenderer(
  pi: ExtensionAPI,
  getKeybindings: () => Pick<KeybindingsManager, "getKeys"> | undefined,
): void {
  if (typeof pi.registerToolRenderer !== "function") return;
  pi.registerToolRenderer((toolName, next): ToolRenderers | undefined => {
    if (toolName !== "grep" && toolName !== "find" && toolName !== "ls") {
      return next();
    }
    const label = mapToolDisplayName(toolName);
    const compOf = (prev: Component | undefined) => prev instanceof ResponsiveLinesComponent ? prev : new ResponsiveLinesComponent();

    interface GenericRendererState {
      status?: ToolStatus;
      claudeCall?: ResponsiveLinesComponent;
    }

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
        state.status = resolveExploreCallStatus(
          {
            isPartial: options.isPartial,
            isError: Boolean(context.isError),
            executionStarted: true,
          },
          { distinguishPending: true },
        );
        state.claudeCall?.invalidate();

        if (options.isPartial) {
          comp.setRenderer(() => [], { linesAlreadyFit: true });
          return comp;
        }
        const rawText = extractResultText(result.content);
        const args = context.args && typeof context.args === "object" ? (context.args as Record<string, unknown>) : {};
        const parsed = parseExploreOutput(toolName, rawText, result.details, args);
        const detailWarning = formatGenericTruncationDetails(result.details);
        comp.setRenderer((width) => {
          const safeWidth = normalizeWidth(width);
          if (!safeWidth) return [];
          const pad = resolveOutputPad(safeWidth, outputPad);
          const inner = safeWidth - pad * 2;
          const indent = inner >= CONT_INDENT.length + 2 ? CONT_INDENT : "";
          const lead = indent ? CONNECTOR : "";
          const contentWidth = Math.max(1, inner - indent.length);
          if (context.isError) {
            if (!options.expanded) {
              const first = cleanInlineText(rawText.split("\n", 1)[0] ?? "") || parsed.notices[0] || "Failed";
              return padOutputLines([renderClaudeConnectorLine(first, "error", theme, inner)], width, pad);
            }
            const errLines = rawText ? rawText.replace(/\r\n/gu, "\n").split("\n") : [parsed.notices[0] ?? "Failed"];
            const out = wrapExpandedLines(errLines, contentWidth, (segment, isFirst) =>
              fitToWidth(`${theme.fg("dim", isFirst ? lead : indent)}${theme.fg("error", segment)}`, inner, { ellipsis: "…" }),
            );
            return padOutputLines(out, width, pad);
          }
          const { summary, expandable } = summarizeGenericOutput(toolName, parsed);
          const expandKeys = resolveExpandKeys(getKeybindings, context);
          const hint = options.expanded || !expandable || !expandKeys ? "" : theme.fg("dim", ` (${expandKeys} to expand)`);
          const out = [fitToWidth(`${theme.fg("dim", CONNECTOR)}${theme.fg("muted", summary)}${hint}`, inner)];
          if (options.expanded && expandable) {
            out.push(...wrapExpandedLines(parsed.bodyLines, contentWidth, (segment) =>
              fitToWidth(`${indent}${theme.fg("toolOutput", segment)}`, inner, { ellipsis: "…" }),
            ));
          }
          const allNotices = parsed.notices.length > 0 ? parsed.notices : (detailWarning ? [detailWarning] : []);
          for (const notice of allNotices) {
            for (const wrapped of wrapTextWithAnsi(notice, contentWidth)) {
              out.push(fitToWidth(`${indent}${theme.fg("warning", wrapped)}`, inner, { ellipsis: "…" }));
            }
          }
          return padOutputLines(out, width, pad);
        }, { linesAlreadyFit: true });
        return comp;
      },
    };
  });
}
