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
import { codexToolMarker, colorModeOf, diffBgAnsi } from "./codex-palette.js";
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
import { canMemoizeTheme, getToolThemeFingerprint } from "../../../shared/ui/theme-fingerprint.js";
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
  const language = getLanguageFromPath(path);
  const codeForeground = theme.getFgAnsi("toolDiffContext");
  const addBg = diffBgAnsi(theme, "added");
  const delBg = diffBgAnsi(theme, "removed");
  const addedSign = theme.fg("toolDiffAdded", "+");
  const removedSign = theme.fg("toolDiffRemoved", "-");
  const fastSigns = fastVisibleWidth(addedSign) === 1 && fastVisibleWidth(removedSign) === 1;
  const blankLineNumber = " ".repeat(lineNumberWidth);
  const hunkRow = fitToWidth(`${DIFF_INDENT}${blankLineNumber} ${ANSI_DIM}⋮${ANSI_INTENSITY_RESET}`, safeWidth);
  const gutterTotal = DIFF_INDENT.length + lineNumberWidth + 2; // "    " + lineNum + " " + sign
  const canDirectFit = fastSigns && safeWidth > gutterTotal;
  const codeRoom = Math.max(1, safeWidth - gutterTotal);
  const continuationPrefix = `${DIFF_INDENT}${" ".repeat(lineNumberWidth + 2)}`;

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
    const highlighted = highlightedLines?.[index] ?? line.highlightedText ?? (language
      ? highlightDiffLine(line.text, language)
      : line.text);
    const code = paintForeground(highlighted, codeForeground);
    const bg = line.kind === "added" ? addBg : line.kind === "removed" ? delBg : "";

    const codeW = fastVisibleWidth(code);
    if (codeW >= 0 && codeW <= codeRoom) {
      const row = `${DIFF_INDENT}${gutter} ${sign}${code}`;
      if (canDirectFit) {
        if (!bg) {
          out.push(row);
        } else {
          const padded = codeW < codeRoom ? `${row}${" ".repeat(codeRoom - codeW)}` : row;
          out.push(paintFittedBackground(padded, bg));
        }
      } else {
        const fitted = fitToWidth(row, safeWidth, { ellipsis: "…", pad: Boolean(bg) });
        out.push(bg ? paintFittedBackground(fitted, bg) : fitted);
      }
      continue;
    }

    const wrapped = wrapSingleLineFast(code, codeRoom);
    const chunksLen = wrapped.length;
    if (chunksLen === 0) {
      const row = `${DIFF_INDENT}${gutter} ${sign}`;
      const fitted = canDirectFit
        ? (bg ? `${row}${" ".repeat(codeRoom)}` : row)
        : fitToWidth(row, safeWidth, { ellipsis: "…", pad: Boolean(bg) });
      out.push(bg ? paintFittedBackground(fitted, bg) : fitted);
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
          const padded = chunkW < codeRoom ? `${row}${" ".repeat(codeRoom - chunkW)}` : row;
          out.push(paintFittedBackground(padded, bg));
        }
      } else {
        const fitted = fitToWidth(`${prefix}${chunk}`, safeWidth, {
          ellipsis: "…",
          pad: Boolean(bg),
        });
        out.push(bg ? paintFittedBackground(fitted, bg) : fitted);
      }
    }
  }
  return out;
}

function formatPendingMutationTitle(action: string, path: string, theme: Theme, width: number, executionStarted: boolean): string {
  const marker = codexToolMarker(theme, executionStarted ? "running" : "pending", "mutation");
  return fitToWidth(`${marker} ${theme.bold(theme.fg("toolTitle", action))} ${theme.fg("text", path || "(unknown path)")}`, width, { ellipsis: "…" });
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
    { ellipsis: "…" },
  );
}

/** Codex CLI v0.172.0 always renders both (+A -R) counts (diff_render.rs:432-440). */
function formatDiffStats(stats: { added: number; removed: number }, theme: Theme): string {
  return `${theme.fg("text", "(")}${theme.fg("success", `+${stats.added}`)} ${theme.fg("error", `-${stats.removed}`)}${theme.fg("text", ")")}`;
}

function countWrappedDiffRows(lines: readonly DisplayDiffLine[], startIndex: number, codeRoom: number): VisualRowCount {
  let total = 0;
  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i]!;
    total += line.kind === "hunk" || !line.text ? 1 : countWrappedSingleLineFast(line.text, codeRoom);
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
      : fitToWidth(state.settledTitle, width, { ellipsis: "…" });
  },
  writeHeading(state, path, theme, width, started) {
    if (!state.status || state.status === "pending") return formatPendingMutationTitle("Writing", path, theme, width, started);
    if (state.status === "error") return fitToWidth(formatMutationFailureTitle("Write failed", path, theme, state.failureStatus), width, { ellipsis: "…" });
    const suffix = state.metrics ? theme.fg("dim", `(${formatLineCount(state.metrics.lineCount)})`) : "";
    return fitToWidth(state.settledTitle ?? formatEditTitle("Wrote", path, theme, suffix), width, { ellipsis: "…" });
  },
  failureTitle: formatMutationFailureTitle,
  successTitle(action, path, theme, stats) {
    return formatEditTitle(action, path, theme, stats ? formatDiffStats(stats, theme) : "");
  },
  notice: (text, color, theme, width) => {
    const body = text.trim() || "(error details unavailable)";
    const prefix = theme.fg("dim", "  └ ");
    const detailColor = color === "error" ? "dim" : color;
    return fitToWidth(`${prefix}${theme.fg(detailColor, body)}`, width, { ellipsis: "…" });
  },
  applied: (theme, width) => fitToWidth(`${theme.fg("dim", "  └ ")}${theme.fg("dim", "Applied")}`, width, { ellipsis: "…" }),
  collapsedLines: () => COLLAPSED_DIFF_LINES,
  diff({ visible, allLines, collapsedLimit, theme, width, path, highlighted, expanded, expandKeys }) {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];
    const lineNumberWidth = getDisplayLineNumberWidth(allLines);
    const rendered = renderDisplayDiff(visible, theme, safeWidth, path, highlighted, lineNumberWidth);
    if (!expanded) {
      const codeRoom = Math.max(1, safeWidth - (DIFF_INDENT.length + lineNumberWidth + 2));
      const { lines, hiddenRows } = collapseVisualDiffRows(
        rendered,
        allLines,
        visible.length,
        collapsedLimit,
        (startIndex) => countWrappedDiffRows(allLines, startIndex, codeRoom),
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
          { ellipsis: "…" },
        );
        const detail = formatExploreDetailPrecleaned(kind, cleanedPattern, cleanedPath, theme, inner);
        return [heading, detail];
      }, callKey);
    },
    renderResult(result, { expanded, isPartial }, theme: Theme, context) {
      const outputPad = normalizeOutputPad(context.outputPad);
      if (isPartial) return updateFittedLines(context.lastComponent, outputPad, () => [], "explore-partial");
      const expandKeys = resolveKeyText(context as Partial<HostKeybindingHints>, getKeybindings(), "app.tools.expand");
      // Width-independent parsing runs once per result update, not on every resize.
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
            return [fitToWidth(`${indent}${theme.fg(color, first)}`, inner, { ellipsis: "…" })];
          }
          const contentWidth = Math.max(1, inner - indent.length);
          return wrapExpandedLines(errLines, contentWidth, (segment) =>
            fitToWidth(`${indent}${theme.fg(color, segment)}`, inner, { ellipsis: "…" }),
          );
        });
      }
      const parsed = parseExploreOutput(kind, raw, result.details, asRecord(context.args));
      const summary = parsed.itemCount > 0 ? formatExploreSummary(kind, parsed, expandKeys) : undefined;
      return updateFittedLines(context.lastComponent, outputPad, (inner) => {
        const indent = inner >= 8 ? "    " : "";
        const contentWidth = Math.max(1, inner - indent.length);
        if (parsed.emptySentinel) {
          return [fitToWidth(`${indent}${theme.fg("dim", parsed.emptySentinel)}`, inner, { ellipsis: "…" })];
        }
        if (!expanded) {
          const out: string[] = [];
          if (summary) {
            out.push(fitToWidth(`${indent}${theme.fg("dim", summary)}`, inner, { ellipsis: "…" }));
          }
          for (let i = 0; i < parsed.notices.length; i++) {
            const wrapped = wrapTextWithAnsiFast(parsed.notices[i]!, contentWidth);
            for (let j = 0; j < wrapped.length; j++) {
              out.push(fitToWidth(`${indent}${theme.fg("dim", wrapped[j]!)}`, inner, { ellipsis: "…" }));
            }
          }
          return out;
        }
        const out = wrapExpandedLines(parsed.bodyLines, contentWidth, (segment) =>
          fitToWidth(`${indent}${theme.fg("dim", segment)}`, inner, { ellipsis: "…" }),
        );
        for (let i = 0; i < parsed.notices.length; i++) {
          const wrapped = wrapTextWithAnsiFast(parsed.notices[i]!, contentWidth);
          for (let j = 0; j < wrapped.length; j++) {
            out.push(fitToWidth(`${indent}${theme.fg("dim", wrapped[j]!)}`, inner, { ellipsis: "…" }));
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
    return fitToWidth(`${prefix}${theme.fg("accent", "List")} ${theme.fg("text", path || ".")}`, width, { ellipsis: "…" });
  }
  const target = pattern && path
    ? `${theme.fg("text", pattern)}${theme.fg("dim", " in ")}${theme.fg("text", path)}`
    : theme.fg("text", pattern || path || ".");
  return fitToWidth(`${prefix}${theme.fg("accent", "Search")} ${target}`, width, { ellipsis: "…" });
}

interface PowerShellCallState {
  psHighlight?: {
    cmd: string;
    syntaxFp: string;
    styledCmd: string;
  };
}

function powerShellSyntaxFingerprint(theme: Theme): string {
  if (canMemoizeTheme(theme)) {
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
        return [fitToWidth(heading, inner, { ellipsis: "…" })];
      }, callKey);
    },
    renderResult(result, { expanded, isPartial }, theme: Theme, context) {
      const outputPad = normalizeOutputPad(context.outputPad);
      // Width-independent text extraction and line selection run once per result update.
      const raw = extractResultText(result.content);
      if (raw.length === 0) {
        if (isPartial) return updateFittedLines(context.lastComponent, outputPad, () => [], "ps-partial-empty");
        return updateFittedLines(context.lastComponent, outputPad, (inner) => {
          return [fitToWidth(`${theme.fg("dim", "  └ (no output)")}`, inner, { ellipsis: "…" })];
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
            fitToWidth(`${isFirst ? paintedElbow : paintedCont}${theme.fg("dim", segment)}`, inner, { ellipsis: "…" }),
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
          out[i] = fitToWidth(`${i === 0 ? paintedElbow : paintedCont}${shown[i]!}`, inner, { ellipsis: "…" });
        }
        if (hiddenNotice) out[shown.length] = fitToWidth(`${contIndent}${hiddenNotice}`, inner, { ellipsis: "…" });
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
