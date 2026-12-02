import {
  getLanguageFromPath,
  highlightCode,
  type ExtensionAPI,
  type KeybindingsManager,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";

import { renderBashGroup } from "./bash-group-layout.js";
import { codexToolMarker, diffBgAnsi } from "./codex-palette.js";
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
  fitToWidth,
  normalizeOutputPad,
  normalizeWidth,
  padOutputLines,
  paintFittedBackground,
  paintForeground,
  resolveOutputPad,
} from "../../../shared/ui/layout.js";
import { ResponsiveLinesComponent } from "../../../shared/ui/responsive-lines.js";
import { hostKeybindingHints, type HostKeybindingHints } from "../../../shared/ui/keybinding-hints.js";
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
  const gutterTotal = DIFF_INDENT.length + lineNumberWidth + 2; // "    " + lineNum + " " + sign
  const codeRoom = Math.max(1, safeWidth - gutterTotal);
  const continuationPrefix = `${DIFF_INDENT}${" ".repeat(lineNumberWidth + 2)}`;

  const out: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.kind === "hunk") {
      out.push(fitToWidth(`${DIFF_INDENT}${" ".repeat(lineNumberWidth)} ${ANSI_DIM}⋮${ANSI_INTENSITY_RESET}`, safeWidth));
      continue;
    }

    const lineNumber = line.lineNumber === undefined
      ? " ".repeat(lineNumberWidth)
      : String(line.lineNumber).padStart(lineNumberWidth);
    const gutter = `${ANSI_DIM}${ANSI_DEFAULT_FOREGROUND}${lineNumber}${ANSI_INTENSITY_RESET}`;
    const sign = line.kind === "added"
      ? theme.fg("toolDiffAdded", "+")
      : line.kind === "removed"
        ? theme.fg("toolDiffRemoved", "-")
        : " ";
    const highlighted = highlightedLines?.[index] ?? line.highlightedText ?? (language
      ? highlightDiffLine(line.text, language)
      : line.text);
    const code = paintForeground(highlighted, codeForeground);
    const bg = line.kind === "added" ? addBg : line.kind === "removed" ? delBg : "";
    const wrapped = wrapTextWithAnsi(code, codeRoom);
    const chunks = wrapped.length > 0 ? wrapped : [""];

    for (let partIndex = 0; partIndex < chunks.length; partIndex++) {
      const prefix = partIndex === 0 ? `${DIFF_INDENT}${gutter} ${sign}` : continuationPrefix;
      const fitted = fitToWidth(`${prefix}${chunks[partIndex]!}`, safeWidth, {
        ellipsis: "…",
        pad: Boolean(bg),
      });
      out.push(bg ? paintFittedBackground(fitted, bg) : fitted);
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
  const parts = [
    codexToolMarker(theme, "completed", "mutation"),
    theme.bold(theme.fg("toolTitle", action)),
    theme.fg("text", path || "(unknown path)"),
  ];
  if (suffix) parts.push(suffix);
  return parts.join(" ");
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

const ASCII_SPACE = 0x20;
const ASCII_TILDE = 0x7e;

/**
 * Classify `text` in one pass: 0 = contains a char outside printable ASCII (0x20..0x7E),
 * 1 = printable ASCII containing at least one space, 2 = printable ASCII without spaces.
 */
function classifyPrintableAscii(text: string): 0 | 1 | 2 {
  let hasSpace = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < ASCII_SPACE || code > ASCII_TILDE) return 0;
    if (code === ASCII_SPACE) hasSpace = true;
  }
  return hasSpace ? 1 : 2;
}

/** Visual rows `wrapTextWithAnsi(text, codeRoom)` would produce, without allocating segments when provably equal. */
function countWrappedTextRows(text: string, codeRoom: number): number {
  const kind = classifyPrintableAscii(text);
  if (kind !== 0 && text.length <= codeRoom) return 1;
  // A single unbroken printable-ASCII token is hard-broken every `codeRoom` columns (one column per char).
  if (kind === 2) return Math.ceil(text.length / codeRoom);
  const wrapped = wrapTextWithAnsi(text, codeRoom);
  return wrapped.length > 0 ? wrapped.length : 1;
}

function countWrappedDiffRows(lines: readonly DisplayDiffLine[], startIndex: number, codeRoom: number): VisualRowCount {
  let total = 0;
  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i]!;
    total += line.kind === "hunk" || !line.text ? 1 : countWrappedTextRows(line.text, codeRoom);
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
): ResponsiveLinesComponent {
  const component = lastComponent instanceof ResponsiveLinesComponent ? lastComponent : new ResponsiveLinesComponent();
  component.setRenderer((width) => {
    const pad = resolveOutputPad(width, outputPad);
    const lines = render(width - pad * 2);
    return pad === 0 ? lines : padOutputLines(lines, width, pad);
  }, { linesAlreadyFit: true });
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
      return updateFittedLines(context.lastComponent, outputPad, (inner) => {
        const status = resolveExploreCallStatus({
          isPartial: context.isPartial,
          isError: Boolean(context.isError),
          executionStarted: Boolean(context.executionStarted),
        });
        const settled = status !== "running" && status !== "pending";
        const marker = codexToolMarker(theme, status, "explore");
        const heading = fitToWidth(
          `${marker} ${theme.bold(theme.fg("toolTitle", settled ? "Explored" : "Exploring"))}`,
          inner,
          { ellipsis: "…" },
        );
        const detail = formatExploreDetail(kind, record, theme, inner);
        return [heading, detail];
      });
    },
    renderResult(result, { expanded, isPartial }, theme: Theme, context) {
      const outputPad = normalizeOutputPad(context.outputPad);
      const expandKeys = hostKeybindingHints(context as Partial<HostKeybindingHints>, getKeybindings()).keyText("app.tools.expand");
      if (isPartial) return updateFittedLines(context.lastComponent, outputPad, () => []);
      // Width-independent parsing runs once per result update, not on every resize.
      const raw = extractResultText(result.content);
      if (context.isError) {
        const status = fileFailureStatus(result.content);
        const color = status === "interrupted" ? "warning" : "error";
        const first = cleanInlineText(raw.split("\n", 1)[0] ?? "") || `${kind} failed`;
        const errLines = raw ? raw.replace(/\r\n/gu, "\n").split("\n") : [`${kind} failed`];
        return updateFittedLines(context.lastComponent, outputPad, (inner) => {
          const indent = inner >= 8 ? "    " : "";
          if (!expanded) {
            return [fitToWidth(`${indent}${theme.fg(color, first)}`, inner, { ellipsis: "…" })];
          }
          const contentWidth = Math.max(1, inner - indent.length);
          const out = wrapExpandedLines(errLines, contentWidth, (segment) =>
            fitToWidth(`${indent}${theme.fg(color, segment)}`, inner, { ellipsis: "…" }),
          );
          return out;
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
          for (const notice of parsed.notices) {
            for (const wrapped of wrapTextWithAnsi(notice, contentWidth)) {
              out.push(fitToWidth(`${indent}${theme.fg("dim", wrapped)}`, inner, { ellipsis: "…" }));
            }
          }
          return out;
        }
        const out = wrapExpandedLines(parsed.bodyLines, contentWidth, (segment) =>
          fitToWidth(`${indent}${theme.fg("dim", segment)}`, inner, { ellipsis: "…" }),
        );
        for (const notice of parsed.notices) {
          for (const wrapped of wrapTextWithAnsi(notice, contentWidth)) {
            out.push(fitToWidth(`${indent}${theme.fg("dim", wrapped)}`, inner, { ellipsis: "…" }));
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

function formatExploreDetail(kind: ExploreToolKind, args: Record<string, unknown>, theme: Theme, width: number): string {
  const prefix = width >= 6 ? theme.fg("dim", "  └ ") : "";
  if (kind === "ls") {
    const path = typeof args.path === "string" && args.path.trim() ? cleanInlineText(args.path) : ".";
    return fitToWidth(`${prefix}${theme.fg("accent", "List")} ${theme.fg("text", path)}`, width, { ellipsis: "…" });
  }
  const pattern = typeof args.pattern === "string" ? cleanInlineText(args.pattern) : "";
  const path = typeof args.path === "string" && args.path.trim() ? cleanInlineText(args.path) : "";
  const target = pattern && path
    ? `${theme.fg("text", pattern)}${theme.fg("dim", " in ")}${theme.fg("text", path)}`
    : theme.fg("text", pattern || path || ".");
  return fitToWidth(`${prefix}${theme.fg("accent", "Search")} ${target}`, width, { ellipsis: "…" });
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
      const marker = codexToolMarker(theme, status, "bash");
      const verb = !settled ? "Running" : context.isError ? "Failed" : "Ran";
      const cmd = typeof record.command === "string" ? cleanInlineText(record.command) : "…";
      let styledCmd = theme.fg("text", cmd);
      try {
        const textFg = typeof theme.getFgAnsi === "function" ? theme.getFgAnsi("text") : "";
        const first = highlightCode(cmd, "powershell")[0] ?? cmd;
        styledCmd = textFg ? paintForeground(first, textFg) : first;
      } catch {
        // Keep plain command text on unsupported grammar.
      }
      const heading = `${marker} ${theme.bold(theme.fg("toolTitle", verb))} ${styledCmd}`;
      return updateFittedLines(context.lastComponent, outputPad, (inner) => {
        return [fitToWidth(heading, inner, { ellipsis: "…" })];
      });
    },
    renderResult(result, { expanded, isPartial }, theme: Theme, context) {
      const outputPad = normalizeOutputPad(context.outputPad);
      const expandKeys = hostKeybindingHints(context as Partial<HostKeybindingHints>, getKeybindings()).keyText("app.tools.expand");
      // Width-independent text extraction and line selection run once per result update.
      const raw = extractResultText(result.content);
      if (raw.length === 0) {
        if (isPartial) return updateFittedLines(context.lastComponent, outputPad, () => []);
        return updateFittedLines(context.lastComponent, outputPad, (inner) => {
          return [fitToWidth(`${theme.fg("dim", "  └ (no output)")}`, inner, { ellipsis: "…" })];
        });
      }
      const normalizedLines = raw.replace(/\r\n/gu, "\n").split("\n");
      if (expanded) {
        return updateFittedLines(context.lastComponent, outputPad, (inner) => {
          const elbow = inner >= 6 ? "  └ " : "";
          const contIndent = inner >= 6 ? "    " : "";
          const contentWidth = Math.max(1, inner - contIndent.length);
          const out = wrapExpandedLines(normalizedLines, contentWidth, (segment, isFirst) =>
            fitToWidth(`${theme.fg("dim", isFirst ? elbow : contIndent)}${theme.fg("dim", segment)}`, inner, { ellipsis: "…" }),
          );
          return out;
        });
      }
      const nonBlank = normalizedLines.filter(line => line.trim().length > 0);
      const compactLines = nonBlank.length > 0 ? nonBlank : normalizedLines;
      const shown = compactLines.slice(-3).map(line => theme.fg("dim", cleanTerminalText(line)));
      const hidden = compactLines.length - shown.length;
      const hiddenNotice = hidden > 0
        ? theme.fg("dim", `… +${hidden} earlier ${hidden === 1 ? "line" : "lines"}${expandKeys ? ` (${expandKeys} to expand)` : ""}`)
        : undefined;
      return updateFittedLines(context.lastComponent, outputPad, (inner) => {
        const elbow = inner >= 6 ? "  └ " : "";
        const contIndent = inner >= 6 ? "    " : "";
        const out = shown.map((line, i) => fitToWidth(`${theme.fg("dim", i === 0 ? elbow : contIndent)}${line}`, inner, { ellipsis: "…" }));
        if (hiddenNotice) out.push(fitToWidth(`${contIndent}${hiddenNotice}`, inner, { ellipsis: "…" }));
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
