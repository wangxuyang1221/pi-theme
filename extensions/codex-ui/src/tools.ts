import {
  getLanguageFromPath,
  highlightCode,
  type ExtensionAPI,
  type KeybindingsManager,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

import { renderBashGroup } from "./bash-group-layout.js";
import { codexToolMarker, colorModeOf, diffBgAnsi, isNoColor } from "./codex-palette.js";
import {
  cleanInlineText,
  cleanTerminalText,
  extractResultText,
  parseExploreOutput,
  resolveExploreCallStatus,
  wrapExpandedLines,
  type ExploreToolKind,
} from "../../../shared/ui/explore-output.js";
import {
  countWrappedSingleLineFast,
  fastVisibleWidth,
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
import { ResponsiveLinesComponent } from "../../../shared/ui/responsive-lines.js";
import { resolveKeyText, type HostKeybindingHints } from "../../../shared/ui/keybinding-hints.js";
import { getEditSyntaxFingerprint } from "../../../shared/ui/syntax-palette.js";
import { getThemeMemoToken, getToolThemeFingerprint } from "../../../shared/ui/theme-fingerprint.js";
import { fileFailureStatus, type ToolFailureStatus } from "../../../shared/ui/tool-status.js";
import {
  collapseVisualDiffRows,
  registerTools,
  type ToolLayout,
  type ToolFactories,
  type ToolRenderServices,
  type DisplayDiffLine,
  type VisualRowCount,
  getDisplayLineNumberWidth,
  highlightDiffLine,
} from "../../../shared/ui/native-tools.js";
import { renderReadGroup } from "./read-group-layout.js";

export {
  parseDisplayDiff,
  parseUnifiedPatch,
  getDisplayLineNumberWidth,
  type DisplayDiffLine,
  type ToolFactories as CodexToolFactories,
  type ToolRenderServices as CodexToolRenderServices,
} from "../../../shared/ui/native-tools.js";

// Codex CLI v0.172.0 compact diff preview budget (history_cell/patches.rs:47-52, activity_preview.rs:7).
const COLLAPSED_DIFF_LINES = 3;
const DIFF_INDENT = "    ";
const ANSI_DEFAULT_FOREGROUND = "\x1b[39m";
const ANSI_DIM = "\x1b[2m";
const ANSI_INTENSITY_RESET = "\x1b[22m";
const ANSI_BG_RESET = "\x1b[49m";
const ELLIPSIS_OPTIONS = { ellipsis: "…" } as const;
const ELLIPSIS_PAD_OPTIONS = { ellipsis: "…", pad: true } as const;
const ELLIPSIS_NOPAD_OPTIONS = { ellipsis: "…", pad: false } as const;

const SPACES_CACHE_MAX = 256;
const SPACES_TABLE: string[] = [""];

function spaces(count: number): string {
  if (count <= 0) return "";
  if (count <= SPACES_CACHE_MAX) {
    let s = SPACES_TABLE[count];
    if (s === undefined) {
      s = " ".repeat(count);
      SPACES_TABLE[count] = s;
    }
    return s;
  }
  return " ".repeat(count);
}

function fastPaintFittedBg(line: string, bg: string): string {
  if (!line.includes("\x1b[0m") && !line.includes("\x1b[m")) {
    return `${bg}${line}${ANSI_BG_RESET}`;
  }
  return paintFittedBackground(line, bg);
}

interface PreparedDiffSlot {
  highlighted: readonly string[] | undefined;
  count: number;
  lineNumberWidth: number;
  codeForeground: string;
  addBg: string;
  delBg: string;
  addedSign: string;
  removedSign: string;
  // Flat parallel arrays avoid allocating a 9-field object per diff line.
  codes: string[];
  codeWs: Int32Array;
  prefixes: string[];
  rows: string[];
  bgs: string[];
  bgPrefixes: string[];
}

interface DiffLineMetrics {
  length: number;
  lineNumberWidth: number;
  lineWidths: Int32Array | undefined;
  maxFastWidth: number;
  preparedSlots: PreparedDiffSlot[];
}

const diffMetricsCache = new WeakMap<readonly DisplayDiffLine[], DiffLineMetrics>();

function getDiffMetrics(allLines: readonly DisplayDiffLine[]): DiffLineMetrics {
  let metrics = diffMetricsCache.get(allLines);
  if (metrics !== undefined && metrics.length === allLines.length) {
    return metrics;
  }
  metrics = {
    length: allLines.length,
    lineNumberWidth: getDisplayLineNumberWidth(allLines),
    lineWidths: undefined,
    maxFastWidth: -2,
    preparedSlots: [],
  };
  diffMetricsCache.set(allLines, metrics);
  return metrics;
}

function buildPreparedDiffSlot(
  lines: readonly DisplayDiffLine[],
  count: number,
  lineNumberWidth: number,
  path: string,
  highlightedLines: readonly string[] | undefined,
  codeForeground: string,
  addBg: string,
  delBg: string,
  addedSign: string,
  removedSign: string,
): PreparedDiffSlot {
  const blankLineNumber = spaces(lineNumberWidth);
  let language: string | undefined;
  let languageResolved = false;
  const codes = new Array<string>(count);
  const codeWs = new Int32Array(count);
  const prefixes = new Array<string>(count);
  const rows = new Array<string>(count);
  const bgs = new Array<string>(count);
  const bgPrefixes = new Array<string>(count);

  for (let index = 0; index < count; index++) {
    const line = lines[index]!;
    if (line.kind === "hunk") {
      codeWs[index] = -2; // sentinel for hunk row
      codes[index] = "";
      prefixes[index] = "";
      rows[index] = "";
      bgs[index] = "";
      bgPrefixes[index] = "";
      continue;
    }
    const lineNumber = line.lineNumber === undefined
      ? blankLineNumber
      : String(line.lineNumber).padStart(lineNumberWidth);
    const gutter = `${ANSI_DIM}${ANSI_DEFAULT_FOREGROUND}${lineNumber}${ANSI_INTENSITY_RESET}`;
    const sign = line.kind === "added"
      ? addedSign
      : line.kind === "removed"
        ? removedSign
        : " ";
    let highlighted = highlightedLines?.[index] ?? line.highlightedText;
    if (highlighted === undefined) {
      if (!languageResolved) {
        language = getLanguageFromPath(path);
        languageResolved = true;
      }
      highlighted = language ? highlightDiffLine(line.text, language) : line.text;
    }
    const code = paintForeground(highlighted, codeForeground);
    const codeW = fastVisibleWidth(code);
    const prefix = `${DIFF_INDENT}${gutter} ${sign}`;
    const row = `${prefix}${code}`;
    const bg = line.kind === "added" ? addBg : line.kind === "removed" ? delBg : "";
    let bgPrefix = "";
    if (bg) {
      bgPrefix = !row.includes("\x1b[0m") && !row.includes("\x1b[m")
        ? `${bg}${row}`
        : paintFittedBackground(row, bg).slice(0, -ANSI_BG_RESET.length);
    }
    codes[index] = code;
    codeWs[index] = codeW;
    prefixes[index] = prefix;
    rows[index] = row;
    bgs[index] = bg;
    bgPrefixes[index] = bgPrefix;
  }

  return {
    highlighted: highlightedLines,
    count,
    lineNumberWidth,
    codeForeground,
    addBg,
    delBg,
    addedSign,
    removedSign,
    codes,
    codeWs,
    prefixes,
    rows,
    bgs,
    bgPrefixes,
  };
}

function renderPreparedDiffSlot(
  slot: PreparedDiffSlot,
  count: number,
  lineNumberWidth: number,
  fastSigns: boolean,
  safeWidth: number,
): string[] {
  const blankLineNumber = spaces(lineNumberWidth);
  const hunkRow = fitToWidth(`${DIFF_INDENT}${blankLineNumber} ${ANSI_DIM}⋮${ANSI_INTENSITY_RESET}`, safeWidth);
  const gutterTotal = DIFF_INDENT.length + lineNumberWidth + 2; // "    " + lineNum + " " + sign
  const canDirectFit = fastSigns && safeWidth > gutterTotal;
  const codeRoom = Math.max(1, safeWidth - gutterTotal);
  const continuationPrefix = `${DIFF_INDENT}${spaces(lineNumberWidth + 2)}`;

  const { codes, codeWs, prefixes, rows, bgs, bgPrefixes } = slot;
  const out: string[] = [];
  for (let index = 0; index < count; index++) {
    const codeW = codeWs[index]!;
    if (codeW === -2) {
      out.push(hunkRow);
      continue;
    }
    const bg = bgs[index]!;
    if (codeW >= 0 && codeW <= codeRoom) {
      if (canDirectFit) {
        if (!bg) {
          out.push(rows[index]!);
        } else {
          out.push(codeW < codeRoom ? `${bgPrefixes[index]!}${spaces(codeRoom - codeW)}${ANSI_BG_RESET}` : `${bgPrefixes[index]!}${ANSI_BG_RESET}`);
        }
      } else {
        const fitted = fitToWidth(rows[index]!, safeWidth, bg ? ELLIPSIS_PAD_OPTIONS : ELLIPSIS_NOPAD_OPTIONS);
        out.push(bg ? fastPaintFittedBg(fitted, bg) : fitted);
      }
      continue;
    }

    const wrapped = wrapSingleLineFast(codes[index]!, codeRoom);
    const chunksLen = wrapped.length;
    if (chunksLen === 0) {
      const pref = prefixes[index]!;
      const fitted = canDirectFit
        ? (bg ? `${pref}${spaces(codeRoom)}` : pref)
        : fitToWidth(pref, safeWidth, bg ? ELLIPSIS_PAD_OPTIONS : ELLIPSIS_NOPAD_OPTIONS);
      out.push(bg ? fastPaintFittedBg(fitted, bg) : fitted);
      continue;
    }

    const firstPrefix = prefixes[index]!;
    for (let partIndex = 0; partIndex < chunksLen; partIndex++) {
      const chunk = wrapped[partIndex]!;
      const prefix = partIndex === 0 ? firstPrefix : continuationPrefix;
      const chunkW = canDirectFit ? fastVisibleWidth(chunk) : -1;
      if (chunkW >= 0 && chunkW <= codeRoom) {
        const row = `${prefix}${chunk}`;
        if (!bg) {
          out.push(row);
        } else {
          const padded = chunkW < codeRoom ? `${row}${spaces(codeRoom - chunkW)}` : row;
          out.push(fastPaintFittedBg(padded, bg));
        }
      } else {
        const fitted = fitToWidth(`${prefix}${chunk}`, safeWidth, bg ? ELLIPSIS_PAD_OPTIONS : ELLIPSIS_NOPAD_OPTIONS);
        out.push(bg ? fastPaintFittedBg(fitted, bg) : fitted);
      }
    }
  }
  return out;
}

function renderPreparedDiff(
  allLines: readonly DisplayDiffLine[],
  count: number,
  theme: Theme,
  safeWidth: number,
  path: string,
  highlightedLines: readonly string[] | undefined,
  metrics: DiffLineMetrics,
): string[] {
  const lineNumberWidth = metrics.lineNumberWidth;
  const noColor = isNoColor();
  const codeForeground = theme.getFgAnsi("toolDiffContext");
  const addBg = diffBgAnsi(theme, "added", noColor);
  const delBg = diffBgAnsi(theme, "removed", noColor);
  const addedSign = theme.fg("toolDiffAdded", "+");
  const removedSign = theme.fg("toolDiffRemoved", "-");
  const fastSigns = fastVisibleWidth(addedSign) === 1 && fastVisibleWidth(removedSign) === 1;

  const slots = metrics.preparedSlots;
  let matched: PreparedDiffSlot | undefined;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!;
    if (
      slot.highlighted === highlightedLines
      && slot.count >= count
      && slot.lineNumberWidth === lineNumberWidth
      && slot.codeForeground === codeForeground
      && slot.addBg === addBg
      && slot.delBg === delBg
      && slot.addedSign === addedSign
      && slot.removedSign === removedSign
    ) {
      matched = slot;
      if (i > 0) {
        slots[i] = slots[0]!;
        slots[0] = slot;
      }
      break;
    }
  }

  if (matched === undefined) {
    matched = buildPreparedDiffSlot(
      allLines,
      count,
      lineNumberWidth,
      path,
      highlightedLines,
      codeForeground,
      addBg,
      delBg,
      addedSign,
      removedSign,
    );
    if (slots.length >= 2) {
      slots[1] = slots[0]!;
      slots[0] = matched;
    } else {
      slots.unshift(matched);
    }
  }

  return renderPreparedDiffSlot(matched, count, lineNumberWidth, fastSigns, safeWidth);
}

/**
 * Codex CLI v0.172.0 unified diff renderer (diff_render.rs:442-675, 884-983):
 * - 4-space outer indent + right-aligned line number + single space + sign (`+`/`-`/` `) + code (no space after sign)
 * - New files (`Added`) render with `+` and add background fill (no `│` special case)
 * - Deleted syntax is NOT dimmed (full syntax legibility over `#4a221d`)
 * - Long diff lines hard-wrap with full-width background fill and aligned continuation gutter
 * - Hunk separator `⋮` aligns directly under the sign column
 */
export function renderDisplayDiff(
  lines: readonly DisplayDiffLine[],
  theme: Theme,
  width: number,
  path = "",
  highlightedLines?: readonly string[],
  lineNumberWidthOverride?: number,
): string[] {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0) return [];

  const lineNumberWidth = lineNumberWidthOverride ?? getDisplayLineNumberWidth(lines);
  const noColor = isNoColor();
  const codeForeground = theme.getFgAnsi("toolDiffContext");
  const addBg = diffBgAnsi(theme, "added", noColor);
  const delBg = diffBgAnsi(theme, "removed", noColor);
  const addedSign = theme.fg("toolDiffAdded", "+");
  const removedSign = theme.fg("toolDiffRemoved", "-");
  const fastSigns = fastVisibleWidth(addedSign) === 1 && fastVisibleWidth(removedSign) === 1;
  const blankLineNumber = spaces(lineNumberWidth);
  const hunkRow = fitToWidth(`${DIFF_INDENT}${blankLineNumber} ${ANSI_DIM}⋮${ANSI_INTENSITY_RESET}`, safeWidth);
  const gutterTotal = DIFF_INDENT.length + lineNumberWidth + 2; // "    " + lineNum + " " + sign
  const canDirectFit = fastSigns && safeWidth > gutterTotal;
  const codeRoom = Math.max(1, safeWidth - gutterTotal);
  const continuationPrefix = `${DIFF_INDENT}${spaces(lineNumberWidth + 2)}`;

  let language: string | undefined;
  let languageResolved = false;
  const out: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.kind === "hunk") {
      out.push(hunkRow);
      continue;
    }

    const lineNumber = line.lineNumber === undefined
      ? blankLineNumber
      : String(line.lineNumber).padStart(lineNumberWidth);
    const gutter = `${ANSI_DIM}${ANSI_DEFAULT_FOREGROUND}${lineNumber}${ANSI_INTENSITY_RESET}`;
    const sign = line.kind === "added"
      ? addedSign
      : line.kind === "removed"
        ? removedSign
        : " ";
    let highlighted = highlightedLines?.[index] ?? line.highlightedText;
    if (highlighted === undefined) {
      if (!languageResolved) {
        language = getLanguageFromPath(path);
        languageResolved = true;
      }
      highlighted = language ? highlightDiffLine(line.text, language) : line.text;
    }
    const code = paintForeground(highlighted, codeForeground);
    const bg = line.kind === "added" ? addBg : line.kind === "removed" ? delBg : "";

    const codeW = fastVisibleWidth(code);
    if (codeW >= 0 && codeW <= codeRoom) {
      const row = `${DIFF_INDENT}${gutter} ${sign}${code}`;
      if (canDirectFit) {
        if (!bg) {
          out.push(row);
        } else {
          const padded = codeW < codeRoom ? `${row}${spaces(codeRoom - codeW)}` : row;
          out.push(fastPaintFittedBg(padded, bg));
        }
      } else {
        const fitted = fitToWidth(row, safeWidth, bg ? ELLIPSIS_PAD_OPTIONS : ELLIPSIS_NOPAD_OPTIONS);
        out.push(bg ? fastPaintFittedBg(fitted, bg) : fitted);
      }
      continue;
    }

    const wrapped = wrapSingleLineFast(code, codeRoom);
    const chunksLen = wrapped.length;
    if (chunksLen === 0) {
      const row = `${DIFF_INDENT}${gutter} ${sign}`;
      const fitted = canDirectFit
        ? (bg ? `${row}${spaces(codeRoom)}` : row)
        : fitToWidth(row, safeWidth, bg ? ELLIPSIS_PAD_OPTIONS : ELLIPSIS_NOPAD_OPTIONS);
      out.push(bg ? fastPaintFittedBg(fitted, bg) : fitted);
      continue;
    }

    for (let partIndex = 0; partIndex < chunksLen; partIndex++) {
      const chunk = wrapped[partIndex]!;
      const prefix = partIndex === 0 ? `${DIFF_INDENT}${gutter} ${sign}` : continuationPrefix;
      const chunkW = canDirectFit ? fastVisibleWidth(chunk) : -1;
      if (chunkW >= 0 && chunkW <= codeRoom) {
        const row = `${prefix}${chunk}`;
        if (!bg) {
          out.push(row);
        } else {
          const padded = chunkW < codeRoom ? `${row}${spaces(codeRoom - chunkW)}` : row;
          out.push(fastPaintFittedBg(padded, bg));
        }
      } else {
        const fitted = fitToWidth(`${prefix}${chunk}`, safeWidth, bg ? ELLIPSIS_PAD_OPTIONS : ELLIPSIS_NOPAD_OPTIONS);
        out.push(bg ? fastPaintFittedBg(fitted, bg) : fitted);
      }
    }
  }
  return out;
}

function formatPendingMutationTitle(action: string, path: string, theme: Theme, width: number, executionStarted: boolean): string {
  const marker = codexToolMarker(theme, executionStarted ? "running" : "pending", "mutation");
  return fitToWidth(`${marker} ${theme.bold(theme.fg("toolTitle", action))} ${theme.fg("text", path || "(unknown path)")}`, width, ELLIPSIS_OPTIONS);
}

function formatMutationFailureTitle(action: string, path: string, theme: Theme, status: ToolFailureStatus = "failed"): string {
  if (status === "interrupted" || status === "timed_out") {
    const label = status === "timed_out" ? "Timed out" : "Interrupted";
    return theme.bold(theme.fg("warning", `✘ ${action} (${label})${path ? ` ${path}` : ""}`));
  }
  // Exact Codex CLI v0.172.0 patch failure line (history_cell/patches.rs:127): bold magenta.
  return theme.bold(theme.fg("thinkingHigh", "✘ Failed to apply patch"));
}

function formatEditTitle(action: string, path: string, theme: Theme, suffix = ""): string {
  const head = `${codexToolMarker(theme, "completed", "mutation")} ${theme.bold(theme.fg("toolTitle", action))} ${theme.fg("text", path || "(unknown path)")}`;
  return suffix ? `${head} ${suffix}` : head;
}

export function renderDiffTruncationFooter(hiddenRows: VisualRowCount, theme: Theme, width: number, expandKeys: string): string {
  return fitToWidth(
    theme.fg("dim", `${DIFF_INDENT}… +${hiddenRows} ${hiddenRows === 1 ? "line" : "lines"}${expandKeys ? ` (${expandKeys} to expand)` : ""}`),
    width,
    ELLIPSIS_OPTIONS,
  );
}

/** Codex CLI v0.172.0 always renders both (+A -R) counts (diff_render.rs:432-440). */
function formatDiffStats(stats: { added: number; removed: number }, theme: Theme): string {
  return `${theme.fg("text", "(")}${theme.fg("success", `+${stats.added}`)} ${theme.fg("error", `-${stats.removed}`)}${theme.fg("text", ")")}`;
}

function countWrappedDiffRows(
  lines: readonly DisplayDiffLine[],
  startIndex: number,
  codeRoom: number,
  metrics: DiffLineMetrics,
): VisualRowCount {
  const len = lines.length;
  if (startIndex >= len) return 0 as VisualRowCount;
  if (metrics.lineWidths === undefined) {
    const widths = new Int32Array(len);
    let maxFast = 0;
    for (let i = 0; i < len; i++) {
      const line = lines[i]!;
      if (line.kind === "hunk" || !line.text) {
        widths[i] = 0;
      } else {
        const w = fastVisibleWidth(line.text);
        widths[i] = w;
        if (w < 0) maxFast = -1;
        else if (maxFast >= 0 && w > maxFast) maxFast = w;
      }
    }
    metrics.lineWidths = widths;
    metrics.maxFastWidth = maxFast;
  }
  if (metrics.maxFastWidth >= 0 && metrics.maxFastWidth <= codeRoom) {
    return (len - startIndex) as VisualRowCount;
  }
  const widths = metrics.lineWidths;
  let total = 0;
  for (let i = startIndex; i < len; i++) {
    const w = widths[i]!;
    total += w >= 0 && w <= codeRoom ? 1 : countWrappedSingleLineFast(lines[i]!.text, codeRoom);
  }
  return total as VisualRowCount;
}

function formatLineCount(count: number): string {
  return `${count} ${count === 1 ? "line" : "lines"}`;
}

export const codexTools: ToolLayout = {
  read: renderReadGroup,
  bash: renderBashGroup,
  editHeading(state, path, theme, width, started) {
    return state.settledTitle === undefined
      ? formatPendingMutationTitle("Editing", path, theme, width, started)
      : fitToWidth(state.settledTitle, width, ELLIPSIS_OPTIONS);
  },
  writeHeading(state, path, theme, width, started) {
    if (!state.status || state.status === "pending") return formatPendingMutationTitle("Writing", path, theme, width, started);
    if (state.status === "error") return fitToWidth(formatMutationFailureTitle("Write failed", path, theme, state.failureStatus), width, ELLIPSIS_OPTIONS);
    const suffix = state.metrics ? theme.fg("dim", `(${formatLineCount(state.metrics.lineCount)})`) : "";
    return fitToWidth(state.settledTitle ?? formatEditTitle("Wrote", path, theme, suffix), width, ELLIPSIS_OPTIONS);
  },
  failureTitle: formatMutationFailureTitle,
  successTitle(action, path, theme, stats) {
    return formatEditTitle(action, path, theme, stats ? formatDiffStats(stats, theme) : "");
  },
  notice: (text, color, theme, width) => {
    const body = text.trim() || "(error details unavailable)";
    const prefix = theme.fg("dim", "  └ ");
    const detailColor = color === "error" ? "dim" : color;
    return fitToWidth(`${prefix}${theme.fg(detailColor, body)}`, width, ELLIPSIS_OPTIONS);
  },
  applied: (theme, width) => fitToWidth(`${theme.fg("dim", "  └ ")}${theme.fg("dim", "Applied")}`, width, ELLIPSIS_OPTIONS),
  collapsedLines: () => COLLAPSED_DIFF_LINES,
  diff({ visible, allLines, collapsedLimit, theme, width, path, highlighted, expanded, expandKeys }) {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];
    const metrics = getDiffMetrics(allLines);
    const rendered = renderPreparedDiff(allLines, visible.length, theme, safeWidth, path, highlighted, metrics);
    if (!expanded) {
      const codeRoom = Math.max(1, safeWidth - (DIFF_INDENT.length + metrics.lineNumberWidth + 2));
      const { lines, hiddenRows } = collapseVisualDiffRows(
        rendered,
        allLines,
        visible.length,
        collapsedLimit,
        (startIndex) => countWrappedDiffRows(allLines, startIndex, codeRoom, metrics),
      );
      if (hiddenRows > 0) {
        lines.push(renderDiffTruncationFooter(hiddenRows, theme, safeWidth, expandKeys));
      }
      return lines;
    }
    return rendered;
  },
};

export function registerCodexTools(pi: ExtensionAPI, factories?: ToolFactories, services?: ToolRenderServices) {
  return registerTools(codexTools, pi, factories, services);
}

// ============================================================================
// Generic Exploring & PowerShell Tool Renderers (grep, find, ls, powershell)
// ============================================================================

/** Renderers fit each row to the inner width before adding the left output padding. */
function updateFittedLines(
  lastComponent: Component | undefined,
  outputPad: number,
  render: (innerWidth: number) => string[],
  key?: string,
): ResponsiveLinesComponent {
  const component = lastComponent instanceof ResponsiveLinesComponent ? lastComponent : new ResponsiveLinesComponent();
  const wrapped = (width: number) => {
    const pad = resolveOutputPad(width, outputPad);
    const lines = render(width - pad * 2);
    return pad === 0 ? lines : padOutputLines(lines, width, pad);
  };
  if (key !== undefined) {
    component.setRendererIfChanged(key, wrapped, { linesAlreadyFit: true });
  } else {
    component.setRenderer(wrapped, { linesAlreadyFit: true });
  }
  return component;
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === "object" ? (args as Record<string, unknown>) : {};
}

interface ExploreResultState {
  parsedExplore?: {
    kind: ExploreToolKind;
    raw: string;
    details: unknown;
    args: unknown;
    parsed: ReturnType<typeof parseExploreOutput>;
  };
}

function createExploreToolRenderer(
  kind: ExploreToolKind,
  getKeybindings: () => KeybindingsManager | undefined,
): ToolRenderers {
  return {
    renderShell: "self",
    renderCall(args: unknown, theme: Theme, context) {
      const record = asRecord(args);
      const outputPad = normalizeOutputPad(context.outputPad);
      const status = resolveExploreCallStatus({
        isPartial: context.isPartial,
        isError: Boolean(context.isError),
        executionStarted: Boolean(context.executionStarted),
      });
      const settled = status !== "running" && status !== "pending";
      const cleanedPath = typeof record.path === "string" && record.path.trim() ? cleanInlineText(record.path) : "";
      const cleanedPattern = kind !== "ls" && typeof record.pattern === "string" ? cleanInlineText(record.pattern) : "";
      const themeKey = getToolThemeFingerprint(theme);
      const callKey = `explore-call\0${kind}\0${status}\0${outputPad}\0${themeKey}\0${cleanedPattern}\0${cleanedPath}`;
      return updateFittedLines(context.lastComponent, outputPad, (inner) => {
        const marker = codexToolMarker(theme, status, "explore");
        const heading = fitToWidth(
          `${marker} ${theme.bold(theme.fg("toolTitle", settled ? "Explored" : "Exploring"))}`,
          inner,
          ELLIPSIS_OPTIONS,
        );
        const detail = formatExploreDetailPrecleaned(kind, cleanedPattern, cleanedPath, theme, inner);
        return [heading, detail];
      }, callKey);
    },
    renderResult(result, { expanded, isPartial }, theme: Theme, context) {
      const outputPad = normalizeOutputPad(context.outputPad);
      if (isPartial) return updateFittedLines(context.lastComponent, outputPad, () => [], "explore-partial");
      const expandKeys = resolveKeyText(context as Partial<HostKeybindingHints>, getKeybindings(), "app.tools.expand");
      // Width-independent parsing runs once per result update, not on every resize or theme switch.
      const raw = extractResultText(result.content);
      if (context.isError) {
        const status = fileFailureStatus(result.content);
        const color = status === "interrupted" ? "warning" : "error";
        const firstNl = raw.indexOf("\n");
        const first = cleanInlineText(firstNl < 0 ? raw : raw.slice(0, firstNl)) || `${kind} failed`;
        const errLines = raw ? (raw.includes("\r") ? raw.replace(/\r\n/gu, "\n") : raw).split("\n") : [`${kind} failed`];
        return updateFittedLines(context.lastComponent, outputPad, (inner) => {
          const indent = inner >= 8 ? "    " : "";
          if (!expanded) {
            return [fitToWidth(`${indent}${theme.fg(color, first)}`, inner, ELLIPSIS_OPTIONS)];
          }
          const contentWidth = Math.max(1, inner - indent.length);
          return wrapExpandedLines(errLines, contentWidth, (segment) =>
            fitToWidth(`${indent}${theme.fg(color, segment)}`, inner, ELLIPSIS_OPTIONS),
          );
        });
      }
      const state = (context.state && typeof context.state === "object"
        ? context.state
        : undefined) as ExploreResultState | undefined;
      let parsed: ReturnType<typeof parseExploreOutput>;
      const cachedParsed = state?.parsedExplore;
      if (
        cachedParsed !== undefined
        && cachedParsed.kind === kind
        && cachedParsed.raw === raw
        && cachedParsed.details === result.details
        && cachedParsed.args === context.args
      ) {
        parsed = cachedParsed.parsed;
      } else {
        parsed = parseExploreOutput(kind, raw, result.details, asRecord(context.args));
        if (state) {
          state.parsedExplore = { kind, raw, details: result.details, args: context.args, parsed };
        }
      }
      const summary = parsed.itemCount > 0 ? formatExploreSummary(kind, parsed, expandKeys) : undefined;
      return updateFittedLines(context.lastComponent, outputPad, (inner) => {
        const indent = inner >= 8 ? "    " : "";
        const contentWidth = Math.max(1, inner - indent.length);
        if (parsed.emptySentinel) {
          return [fitToWidth(`${indent}${theme.fg("dim", parsed.emptySentinel)}`, inner, ELLIPSIS_OPTIONS)];
        }
        if (!expanded) {
          const out: string[] = [];
          if (summary) {
            out.push(fitToWidth(`${indent}${theme.fg("dim", summary)}`, inner, ELLIPSIS_OPTIONS));
          }
          for (let i = 0; i < parsed.notices.length; i++) {
            const wrapped = wrapTextWithAnsiFast(parsed.notices[i]!, contentWidth);
            for (let j = 0; j < wrapped.length; j++) {
              out.push(fitToWidth(`${indent}${theme.fg("dim", wrapped[j]!)}`, inner, ELLIPSIS_OPTIONS));
            }
          }
          return out;
        }
        const out = wrapExpandedLines(parsed.bodyLines, contentWidth, (segment) =>
          fitToWidth(`${indent}${theme.fg("dim", segment)}`, inner, ELLIPSIS_OPTIONS),
        );
        for (let i = 0; i < parsed.notices.length; i++) {
          const wrapped = wrapTextWithAnsiFast(parsed.notices[i]!, contentWidth);
          for (let j = 0; j < wrapped.length; j++) {
            out.push(fitToWidth(`${indent}${theme.fg("dim", wrapped[j]!)}`, inner, ELLIPSIS_OPTIONS));
          }
        }
        return out;
      });
    },
  };
}

function formatExploreSummary(
  kind: ExploreToolKind,
  parsed: { itemCount: number; hasGrepContext: boolean },
  expandKeys: string,
): string {
  const noun = kind === "grep"
    ? (parsed.hasGrepContext
      ? (parsed.itemCount === 1 ? "line" : "lines")
      : (parsed.itemCount === 1 ? "match" : "matches"))
    : kind === "find" ? (parsed.itemCount === 1 ? "file" : "files")
      : (parsed.itemCount === 1 ? "entry" : "entries");
  const hint = expandKeys ? ` (${expandKeys} to expand)` : "";
  return `${parsed.itemCount} ${noun}${hint}`;
}

function formatExploreDetailPrecleaned(
  kind: ExploreToolKind,
  pattern: string,
  path: string,
  theme: Theme,
  width: number,
): string {
  const prefix = width >= 6 ? theme.fg("dim", "  └ ") : "";
  if (kind === "ls") {
    return fitToWidth(`${prefix}${theme.fg("accent", "List")} ${theme.fg("text", path || ".")}`, width, ELLIPSIS_OPTIONS);
  }
  const target = pattern && path
    ? `${theme.fg("text", pattern)}${theme.fg("dim", " in ")}${theme.fg("text", path)}`
    : theme.fg("text", pattern || path || ".");
  return fitToWidth(`${prefix}${theme.fg("accent", "Search")} ${target}`, width, ELLIPSIS_OPTIONS);
}

interface PowerShellCallState {
  psHighlight?: {
    cmd: string;
    syntaxFp: string;
    styledCmd: string;
  };
}

function powerShellSyntaxFingerprint(theme: Theme): string {
  if (getThemeMemoToken(theme) !== undefined) {
    return `${colorModeOf(theme)}\0${getEditSyntaxFingerprint(theme)}`;
  }
  return `${colorModeOf(theme)}\0${typeof theme.getFgAnsi === "function" ? theme.getFgAnsi("text") : ""}\0${getEditSyntaxFingerprint(theme)}`;
}

function createPowerShellToolRenderer(getKeybindings: () => KeybindingsManager | undefined): ToolRenderers {
  return {
    renderShell: "self",
    renderCall(args: unknown, theme: Theme, context) {
      const record = asRecord(args);
      const outputPad = normalizeOutputPad(context.outputPad);
      // The host re-invokes renderCall on invalidate (including theme changes), so the
      // highlighted heading is rebuilt with the active theme while resizes reuse it.
      const status = resolveExploreCallStatus({
        isPartial: context.isPartial,
        isError: Boolean(context.isError),
        executionStarted: Boolean(context.executionStarted),
      });
      const settled = status !== "running" && status !== "pending";
      const verb = !settled ? "Running" : context.isError ? "Failed" : "Ran";
      const cmd = typeof record.command === "string" ? cleanInlineText(record.command) : "…";
      const syntaxFp = powerShellSyntaxFingerprint(theme);
      const state = (context.state && typeof context.state === "object"
        ? context.state
        : undefined) as PowerShellCallState | undefined;

      let styledCmd: string;
      const cachedHighlight = state?.psHighlight;
      if (cachedHighlight && cachedHighlight.cmd === cmd && cachedHighlight.syntaxFp === syntaxFp) {
        styledCmd = cachedHighlight.styledCmd;
      } else {
        styledCmd = theme.fg("text", cmd);
        try {
          const textFg = typeof theme.getFgAnsi === "function" ? theme.getFgAnsi("text") : "";
          const first = highlightCode(cmd, "powershell")[0] ?? cmd;
          styledCmd = textFg ? paintForeground(first, textFg) : first;
        } catch {
          // Keep plain command text on unsupported grammar.
        }
        if (state) {
          state.psHighlight = { cmd, syntaxFp, styledCmd };
        }
      }

      const themeKey = getToolThemeFingerprint(theme);
      const callKey = `ps-call\0${status}\0${verb}\0${outputPad}\0${themeKey}\0${syntaxFp}\0${cmd}`;
      return updateFittedLines(context.lastComponent, outputPad, (inner) => {
        const marker = codexToolMarker(theme, status, "bash");
        const heading = `${marker} ${theme.bold(theme.fg("toolTitle", verb))} ${styledCmd}`;
        return [fitToWidth(heading, inner, ELLIPSIS_OPTIONS)];
      }, callKey);
    },
    renderResult(result, { expanded, isPartial }, theme: Theme, context) {
      const outputPad = normalizeOutputPad(context.outputPad);
      // Width-independent text extraction and line selection run once per result update.
      const raw = extractResultText(result.content);
      if (raw.length === 0) {
        if (isPartial) return updateFittedLines(context.lastComponent, outputPad, () => [], "ps-partial-empty");
        return updateFittedLines(context.lastComponent, outputPad, (inner) => {
          return [fitToWidth(`${theme.fg("dim", "  └ (no output)")}`, inner, ELLIPSIS_OPTIONS)];
        });
      }
      const normalizedLines = (raw.includes("\r") ? raw.replace(/\r\n/gu, "\n") : raw).split("\n");
      if (expanded) {
        return updateFittedLines(context.lastComponent, outputPad, (inner) => {
          const elbow = inner >= 6 ? "  └ " : "";
          const contIndent = inner >= 6 ? "    " : "";
          const contentWidth = Math.max(1, inner - contIndent.length);
          const paintedElbow = elbow ? theme.fg("dim", elbow) : "";
          const paintedCont = contIndent ? theme.fg("dim", contIndent) : "";
          return wrapExpandedLines(normalizedLines, contentWidth, (segment, isFirst) =>
            fitToWidth(`${isFirst ? paintedElbow : paintedCont}${theme.fg("dim", segment)}`, inner, ELLIPSIS_OPTIONS),
          );
        });
      }
      const expandKeys = resolveKeyText(context as Partial<HostKeybindingHints>, getKeybindings(), "app.tools.expand");
      // Select last 3 non-blank lines (or last 3 raw lines if all blank) without allocating a filtered copy.
      let nonBlankCount = 0;
      let nb0 = "";
      let nb1 = "";
      let nb2 = "";
      for (let i = 0; i < normalizedLines.length; i++) {
        const line = normalizedLines[i]!;
        if (line.trim().length > 0) {
          nonBlankCount++;
          nb0 = nb1;
          nb1 = nb2;
          nb2 = line;
        }
      }
      let compactCount: number;
      let tailRaw: string[];
      if (nonBlankCount > 0) {
        compactCount = nonBlankCount;
        tailRaw = nonBlankCount === 1 ? [nb2] : nonBlankCount === 2 ? [nb1, nb2] : [nb0, nb1, nb2];
      } else {
        compactCount = normalizedLines.length;
        tailRaw = normalizedLines.slice(-3);
      }
      const shown = new Array<string>(tailRaw.length);
      for (let i = 0; i < tailRaw.length; i++) {
        shown[i] = theme.fg("dim", cleanTerminalText(tailRaw[i]!));
      }
      const hidden = compactCount - shown.length;
      const hiddenNotice = hidden > 0
        ? theme.fg("dim", `… +${hidden} earlier ${hidden === 1 ? "line" : "lines"}${expandKeys ? ` (${expandKeys} to expand)` : ""}`)
        : undefined;
      return updateFittedLines(context.lastComponent, outputPad, (inner) => {
        const elbow = inner >= 6 ? "  └ " : "";
        const contIndent = inner >= 6 ? "    " : "";
        const paintedElbow = elbow ? theme.fg("dim", elbow) : "";
        const paintedCont = contIndent ? theme.fg("dim", contIndent) : "";
        const out = new Array<string>(shown.length + (hiddenNotice ? 1 : 0));
        for (let i = 0; i < shown.length; i++) {
          out[i] = fitToWidth(`${i === 0 ? paintedElbow : paintedCont}${shown[i]!}`, inner, ELLIPSIS_OPTIONS);
        }
        if (hiddenNotice) out[shown.length] = fitToWidth(`${contIndent}${hiddenNotice}`, inner, ELLIPSIS_OPTIONS);
        return out;
      });
    },
  };
}

export function registerCodexGenericToolRenderers(
  pi: ExtensionAPI,
  getKeybindings: () => KeybindingsManager | undefined,
): void {
  if (typeof pi.registerToolRenderer !== "function") return;
  const grep = createExploreToolRenderer("grep", getKeybindings);
  const find = createExploreToolRenderer("find", getKeybindings);
  const ls = createExploreToolRenderer("ls", getKeybindings);
  const powershell = createPowerShellToolRenderer(getKeybindings);
  pi.registerToolRenderer((toolName, next) => {
    if (toolName === "grep") return grep;
    if (toolName === "find") return find;
    if (toolName === "ls") return ls;
    if (toolName === "powershell") return powershell;
    return next();
  });
}
