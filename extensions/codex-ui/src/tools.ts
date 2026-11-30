import {
  getLanguageFromPath,
  highlightCode,
  type ExtensionAPI,
  type KeybindingsManager,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";

import { renderBashGroup } from "./bash-group-layout.js";
import { codexToolMarker, diffBgAnsi } from "./codex-palette.js";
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
  registerTools,
  type ToolLayout,
  type ToolFactories,
  type ToolRenderServices,
  type DisplayDiffLine,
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

function renderDiffTruncationFooter(remaining: number, theme: Theme, width: number, expandKeys: string): string {
  return fitToWidth(
    theme.fg("dim", `${DIFF_INDENT}… +${remaining} ${remaining === 1 ? "line" : "lines"}${expandKeys ? ` (${expandKeys} to expand)` : ""}`),
    width,
    { ellipsis: "…" },
  );
}

/** Codex CLI v0.172.0 always renders both (+A -R) counts (diff_render.rs:432-440). */
function formatDiffStats(stats: { added: number; removed: number }, theme: Theme): string {
  return `${theme.fg("text", "(")}${theme.fg("success", `+${stats.added}`)} ${theme.fg("error", `-${stats.removed}`)}${theme.fg("text", ")")}`;
}

const ASCII_PRINTABLE_RE = /^[\x20-\x7e]*$/u;

function countWrappedDiffRows(lines: readonly DisplayDiffLine[], startIndex: number, codeRoom: number): number {
  let total = 0;
  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.kind === "hunk" || !line.text) {
      total += 1;
      continue;
    }
    if (line.text.length <= codeRoom && ASCII_PRINTABLE_RE.test(line.text)) {
      total += 1;
      continue;
    }
    const wrapped = wrapTextWithAnsi(line.text, codeRoom);
    total += wrapped.length > 0 ? wrapped.length : 1;
  }
  return total;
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
  diff({ visible, allLines, theme, width, path, highlighted, expanded, remaining, expandKeys }) {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];
    const lineNumberWidth = getDisplayLineNumberWidth(allLines);
    const rendered = renderDisplayDiff(visible, theme, safeWidth, path, highlighted, lineNumberWidth);
    if (!expanded && (remaining > 0 || rendered.length > COLLAPSED_DIFF_LINES)) {
      const capped = rendered.slice(0, COLLAPSED_DIFF_LINES);
      const codeRoom = Math.max(1, safeWidth - (DIFF_INDENT.length + lineNumberWidth + 2));
      const hiddenRemaining = remaining > 0 ? countWrappedDiffRows(allLines, visible.length, codeRoom) : 0;
      const hiddenVisual = Math.max(0, rendered.length - capped.length) + hiddenRemaining;
      capped.push(renderDiffTruncationFooter(hiddenVisual, theme, safeWidth, expandKeys));
      return capped;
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

function cleanLine(text: string): string {
  return stripTerminalSequences(text)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ud800-\udfff\u202a-\u202e\u2066-\u2069\ufff9-\ufffb]/gu, "")
    .replace(/\t/gu, "  ");
}

function cleanInline(text: string): string {
  return cleanLine(text)
    .replace(/[\r\n]+/gu, " ")
    .trim();
}

function extractResultText(content: readonly { type: string; text?: string }[] | undefined): string {
  return (content ?? [])
    .filter(block => block.type === "text" && typeof block.text === "string")
    .map(block => block.text!)
    .join("\n");
}

function updateLines(lastComponent: Component | undefined, render: (width: number) => string[]): ResponsiveLinesComponent {
  if (lastComponent instanceof ResponsiveLinesComponent) {
    lastComponent.setRenderer(render);
    return lastComponent;
  }
  const component = new ResponsiveLinesComponent();
  component.setRenderer(render);
  return component;
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === "object" ? (args as Record<string, unknown>) : {};
}

const EXPLORE_EMPTY_SENTINEL: Record<"grep" | "find" | "ls", string> = {
  grep: "No matches found",
  find: "No files found matching pattern",
  ls: "(empty directory)",
};

function parseExploreOutput(
  kind: "grep" | "find" | "ls",
  raw: string,
  details: unknown,
  args: Record<string, unknown>,
): { emptySentinel?: string; bodyLines: string[]; notice?: string; itemCount: number; hasGrepContext: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { bodyLines: [], itemCount: 0, hasGrepContext: false };
  if (!details && trimmed === EXPLORE_EMPTY_SENTINEL[kind]) {
    return { emptySentinel: trimmed, bodyLines: [], itemCount: 0, hasGrepContext: false };
  }

  let body = raw;
  let notice: string | undefined;
  const noticeIndex = raw.lastIndexOf("\n\n[");
  if (details && noticeIndex >= 0 && raw.trimEnd().endsWith("]")) {
    body = raw.slice(0, noticeIndex);
    notice = cleanInline(raw.slice(noticeIndex + 2));
  }
  const bodyLines = body ? body.replace(/\r\n/gu, "\n").split("\n") : [];
  const nonEmptyLines = bodyLines.filter(line => line.trim().length > 0);
  const hasGrepContext = kind === "grep" && typeof args.context === "number" && args.context > 0;
  return { bodyLines, notice, itemCount: nonEmptyLines.length, hasGrepContext };
}

function createExploreToolRenderer(
  kind: "grep" | "find" | "ls",
  getKeybindings: () => KeybindingsManager | undefined,
): ToolRenderers {
  return {
    renderShell: "self",
    renderCall(args: unknown, theme: Theme, context) {
      const record = asRecord(args);
      const outputPad = normalizeOutputPad(context.outputPad);
      return updateLines(context.lastComponent, (width) => {
        const safeWidth = normalizeWidth(width);
        if (!safeWidth) return [];
        const pad = resolveOutputPad(safeWidth, outputPad);
        const inner = safeWidth - pad * 2;
        // Pi session history replay calls updateResult() without setArgsComplete(), so !isPartial marks settled calls.
        const settled = !context.isPartial;
        const status = !settled ? "running" : context.isError ? "failed" : "completed";
        const marker = codexToolMarker(theme, status, "explore");
        const heading = fitToWidth(
          `${marker} ${theme.bold(theme.fg("toolTitle", settled ? "Explored" : "Exploring"))}`,
          inner,
          { ellipsis: "…" },
        );
        const detail = formatExploreDetail(kind, record, theme, inner);
        return padOutputLines([heading, detail], safeWidth, pad);
      });
    },
    renderResult(result, { expanded, isPartial }, theme: Theme, context) {
      const outputPad = normalizeOutputPad(context.outputPad);
      const expandKeys = hostKeybindingHints(context as Partial<HostKeybindingHints>, getKeybindings()).keyText("app.tools.expand");
      return updateLines(context.lastComponent, (width) => {
        const safeWidth = normalizeWidth(width);
        if (!safeWidth || isPartial) return [];
        const pad = resolveOutputPad(safeWidth, outputPad);
        const inner = safeWidth - pad * 2;
        const indent = inner >= 8 ? "    " : "";
        const contentWidth = Math.max(1, inner - indent.length);
        const raw = extractResultText(result.content);
        if (context.isError) {
          const status = fileFailureStatus(result.content);
          const color = status === "interrupted" ? "warning" : "error";
          if (!expanded) {
            const first = cleanInline(raw.split("\n", 1)[0] ?? "") || `${kind} failed`;
            return padOutputLines([fitToWidth(`${indent}${theme.fg(color, first)}`, inner, { ellipsis: "…" })], safeWidth, pad);
          }
          const errLines = raw ? raw.replace(/\r\n/gu, "\n").split("\n") : [`${kind} failed`];
          const out: string[] = [];
          for (const line of errLines) {
            const cleaned = cleanLine(line);
            const wrapped = cleaned ? wrapTextWithAnsi(cleaned, contentWidth) : [""];
            for (const segment of wrapped.length > 0 ? wrapped : [""]) {
              out.push(fitToWidth(`${indent}${theme.fg(color, segment)}`, inner, { ellipsis: "…" }));
            }
          }
          return padOutputLines(out, safeWidth, pad);
        }
        const parsed = parseExploreOutput(kind, raw, result.details, asRecord(context.args));
        if (parsed.emptySentinel) {
          return padOutputLines(
            [fitToWidth(`${indent}${theme.fg("dim", parsed.emptySentinel)}`, inner, { ellipsis: "…" })],
            safeWidth,
            pad,
          );
        }
        if (!expanded) {
          const out: string[] = [];
          if (parsed.itemCount > 0) {
            const noun = kind === "grep"
              ? (parsed.hasGrepContext
                ? (parsed.itemCount === 1 ? "line" : "lines")
                : (parsed.itemCount === 1 ? "match" : "matches"))
              : kind === "find" ? (parsed.itemCount === 1 ? "file" : "files")
                : (parsed.itemCount === 1 ? "entry" : "entries");
            const hint = expandKeys ? ` (${expandKeys} to expand)` : "";
            out.push(fitToWidth(`${indent}${theme.fg("dim", `${parsed.itemCount} ${noun}${hint}`)}`, inner, { ellipsis: "…" }));
          }
          if (parsed.notice) {
            for (const wrapped of wrapTextWithAnsi(parsed.notice, contentWidth)) {
              out.push(fitToWidth(`${indent}${theme.fg("dim", wrapped)}`, inner, { ellipsis: "…" }));
            }
          }
          return out.length > 0 ? padOutputLines(out, safeWidth, pad) : [];
        }
        const out: string[] = [];
        for (const line of parsed.bodyLines) {
          const cleaned = cleanLine(line);
          const wrapped = cleaned ? wrapTextWithAnsi(cleaned, contentWidth) : [""];
          for (const segment of wrapped.length > 0 ? wrapped : [""]) {
            out.push(fitToWidth(`${indent}${theme.fg("dim", segment)}`, inner, { ellipsis: "…" }));
          }
        }
        if (parsed.notice) {
          for (const wrapped of wrapTextWithAnsi(parsed.notice, contentWidth)) {
            out.push(fitToWidth(`${indent}${theme.fg("dim", wrapped)}`, inner, { ellipsis: "…" }));
          }
        }
        return padOutputLines(out, safeWidth, pad);
      });
    },
  };
}

function formatExploreDetail(kind: "grep" | "find" | "ls", args: Record<string, unknown>, theme: Theme, width: number): string {
  const prefix = width >= 6 ? theme.fg("dim", "  └ ") : "";
  if (kind === "ls") {
    const path = typeof args.path === "string" && args.path.trim() ? cleanInline(args.path) : ".";
    return fitToWidth(`${prefix}${theme.fg("accent", "List")} ${theme.fg("text", path)}`, width, { ellipsis: "…" });
  }
  const pattern = typeof args.pattern === "string" ? cleanInline(args.pattern) : "";
  const path = typeof args.path === "string" && args.path.trim() ? cleanInline(args.path) : "";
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
      return updateLines(context.lastComponent, (width) => {
        const safeWidth = normalizeWidth(width);
        if (!safeWidth) return [];
        const pad = resolveOutputPad(safeWidth, outputPad);
        const inner = safeWidth - pad * 2;
        const settled = !context.isPartial;
        const status = !settled ? "running" : context.isError ? "failed" : "completed";
        const marker = codexToolMarker(theme, status, "bash");
        const verb = !settled ? "Running" : context.isError ? "Failed" : "Ran";
        const cmd = typeof record.command === "string" ? cleanInline(record.command) : "…";
        let styledCmd = theme.fg("text", cmd);
        try {
          const textFg = typeof theme.getFgAnsi === "function" ? theme.getFgAnsi("text") : "";
          const first = highlightCode(cmd, "powershell")[0] ?? cmd;
          styledCmd = textFg ? paintForeground(first, textFg) : first;
        } catch {
          // Keep plain command text on unsupported grammar.
        }
        return padOutputLines(
          [fitToWidth(`${marker} ${theme.bold(theme.fg("toolTitle", verb))} ${styledCmd}`, inner, { ellipsis: "…" })],
          safeWidth,
          pad,
        );
      });
    },
    renderResult(result, { expanded, isPartial }, theme: Theme, context) {
      const outputPad = normalizeOutputPad(context.outputPad);
      const expandKeys = hostKeybindingHints(context as Partial<HostKeybindingHints>, getKeybindings()).keyText("app.tools.expand");
      return updateLines(context.lastComponent, (width) => {
        const safeWidth = normalizeWidth(width);
        if (!safeWidth) return [];
        const pad = resolveOutputPad(safeWidth, outputPad);
        const inner = safeWidth - pad * 2;
        const raw = extractResultText(result.content);
        if (raw.length === 0) {
          if (isPartial) return [];
          return padOutputLines([fitToWidth(`${theme.fg("dim", "  └ (no output)")}`, inner, { ellipsis: "…" })], safeWidth, pad);
        }
        const normalizedLines = raw.replace(/\r\n/gu, "\n").split("\n");
        const elbow = inner >= 6 ? "  └ " : "";
        const contIndent = inner >= 6 ? "    " : "";
        const contentWidth = Math.max(1, inner - contIndent.length);
        if (!expanded) {
          const nonBlank = normalizedLines.filter(line => line.trim().length > 0);
          const compactLines = nonBlank.length > 0 ? nonBlank : normalizedLines;
          const shown = compactLines.slice(-3);
          const out = shown.map((line, i) => fitToWidth(`${theme.fg("dim", i === 0 ? elbow : contIndent)}${theme.fg("dim", cleanLine(line))}`, inner, { ellipsis: "…" }));
          if (compactLines.length > 3) {
            const hidden = compactLines.length - 3;
            out.push(fitToWidth(`${contIndent}${theme.fg("dim", `… +${hidden} earlier ${hidden === 1 ? "line" : "lines"}${expandKeys ? ` (${expandKeys} to expand)` : ""}`)}`, inner, { ellipsis: "…" }));
          }
          return padOutputLines(out, safeWidth, pad);
        }
        const out: string[] = [];
        for (const line of normalizedLines) {
          const cleaned = cleanLine(line);
          const wrapped = cleaned ? wrapTextWithAnsi(cleaned, contentWidth) : [""];
          for (const segment of wrapped.length > 0 ? wrapped : [""]) {
            const prefix = out.length === 0 ? elbow : contIndent;
            out.push(fitToWidth(`${theme.fg("dim", prefix)}${theme.fg("dim", segment)}`, inner, { ellipsis: "…" }));
          }
        }
        return padOutputLines(out, safeWidth, pad);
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
