import { getLanguageFromPath, type Theme } from "@earendil-works/pi-coding-agent";
import {
  normalizeWidth,
  paintFittedBackground,
  paintForeground,
  wrapTextWithAnsiFast,
} from "../../../shared/ui/layout.js";
import {
  countHiddenSourceLines,
  getDisplayLineNumberWidth,
  highlightDiffLine,
  type DiffView,
  type EditState,
  type SourceLineCount,
  type ToolLayout,
  type WriteState,
} from "../../../shared/ui/native-tools.js";
import type { ToolFailureStatus } from "../../../shared/ui/tool-status.js";
import { renderAntigravityBashGroup } from "./bash-layout.js";
import { agPaint, fitText } from "./palette.js";
import { renderAntigravityReadGroup } from "./read-layout.js";
import { agHeading, agRail, agRailWidth, agTruncationRow } from "./tool-grammar.js";

/** Branded diff truncation footer accepting only `SourceLineCount` (1 source line = 1 collapsed row). */
export function renderAntigravityDiffTruncation(
  hiddenLines: SourceLineCount,
  theme: Theme,
  width: number,
  expandKeys: string,
): string {
  return agTruncationRow(theme, normalizeWidth(width), hiddenLines, hiddenLines === 1 ? "line" : "lines", expandKeys);
}

function renderAntigravityDiff(view: DiffView): string[] {
  const safeWidth = normalizeWidth(view.width);
  if (safeWidth === 0) return [];

  const paint = agPaint(view.theme);
  const rail = agRail(paint, safeWidth);
  const railW = agRailWidth(safeWidth);
  const rightRoom = Math.max(1, safeWidth - railW);
  const numWidth = getDisplayLineNumberWidth(view.allLines);
  const language = getLanguageFromPath(view.path);
  const codeFg = paint.noColor ? "" : view.theme.getFgAnsi("toolDiffContext");
  const addBg = paint.noColor ? "" : view.theme.getBgAnsi("toolSuccessBg");
  const removeBg = paint.noColor ? "" : view.theme.getBgAnsi("toolErrorBg");

  const prefixCols = numWidth + 4; // num + " " + sign + "  "
  const codeRoom = Math.max(1, rightRoom - prefixCols);
  const contPrefix = " ".repeat(prefixCols);

  const out: string[] = [];
  for (let i = 0; i < view.visible.length; i++) {
    const line = view.visible[i]!;
    if (line.kind === "hunk") {
      const hunkBody = `${" ".repeat(numWidth + 2)}${paint.fg("dim", "⋯")}`;
      out.push(fitText(`${rail}${hunkBody}`, safeWidth, { ellipsis: "…" }));
      continue;
    }

    const lineNumStr = line.lineNumber === undefined
      ? " ".repeat(numWidth)
      : String(line.lineNumber).padStart(numWidth);
    const numStyled = paint.fg("dim", lineNumStr);
    const signStyled = line.kind === "added"
      ? paint.fg("toolDiffAdded", "+")
      : line.kind === "removed"
        ? paint.fg("toolDiffRemoved", "-")
        : " ";
    const bg = line.kind === "added" ? addBg : line.kind === "removed" ? removeBg : "";

    const rawCode = paint.noColor
      ? line.text
      : (view.highlighted[i] ?? line.highlightedText ?? (language ? highlightDiffLine(line.text, language) : line.text));
    const styledCode = codeFg ? paintForeground(rawCode, codeFg) : rawCode;

    if (!view.expanded) {
      const rowRight = fitText(`${numStyled} ${signStyled}  ${styledCode}`, rightRoom, {
        ellipsis: "…",
        pad: Boolean(bg),
      });
      const paintedRight = bg ? paintFittedBackground(rowRight, bg) : rowRight;
      out.push(`${rail}${paintedRight}`);
    } else {
      const wrapped = wrapTextWithAnsiFast(styledCode, codeRoom);
      const chunks = wrapped.length > 0 ? wrapped : [""];
      for (let partIdx = 0; partIdx < chunks.length; partIdx++) {
        const prefix = partIdx === 0 ? `${numStyled} ${signStyled}  ` : contPrefix;
        const rowRight = fitText(`${prefix}${chunks[partIdx]!}`, rightRoom, {
          ellipsis: "…",
          pad: Boolean(bg),
        });
        const paintedRight = bg ? paintFittedBackground(rowRight, bg) : rowRight;
        out.push(`${rail}${paintedRight}`);
      }
    }
  }

  if (!view.expanded) {
    const hidden = countHiddenSourceLines(view.allLines, view.visible);
    if (hidden > 0) {
      out.push(renderAntigravityDiffTruncation(hidden, view.theme, safeWidth, view.expandKeys));
    }
  }

  return out;
}

function formatStatsBadge(theme: Theme, stats?: { added: number; removed: number }): string {
  if (!stats) return "";
  const paint = agPaint(theme);
  const parts: string[] = [];
  if (stats.added > 0) parts.push(paint.fg("toolDiffAdded", `+${stats.added}`));
  if (stats.removed > 0) parts.push(paint.fg("toolDiffRemoved", `-${stats.removed}`));
  return parts.join(" ");
}

function mapSuccessVerb(action: string): string {
  if (action === "Added") return "Created";
  if (action === "Write") return "Wrote";
  return "Edited";
}

function mapFailureVerb(action: string, status: ToolFailureStatus): string {
  const isWrite = action === "Write" || action === "Added";
  if (status === "interrupted") return isWrite ? "Write interrupted" : "Edit interrupted";
  if (status === "timed_out") return isWrite ? "Write timed out" : "Edit timed out";
  return isWrite ? "Write failed" : "Edit failed";
}

export const antigravityTools: ToolLayout = {
  read: renderAntigravityReadGroup,
  bash: renderAntigravityBashGroup,

  editHeading(state: EditState, path: string, theme: Theme, width: number, started: boolean): string {
    if (state.settledTitle) return fitText(state.settledTitle, normalizeWidth(width), { ellipsis: "…" });
    const paint = agPaint(theme);
    return agHeading({
      paint,
      status: started ? "running" : "pending",
      verb: started ? "Editing" : "Edit",
      target: path,
      width: normalizeWidth(width),
      targetIsPath: true,
    });
  },

  writeHeading(state: WriteState, path: string, theme: Theme, width: number, started: boolean): string {
    const safeWidth = normalizeWidth(width);
    if (state.settledTitle) return fitText(state.settledTitle, safeWidth, { ellipsis: "…" });
    const paint = agPaint(theme);
    if (state.status === "error") {
      return fitText(this.failureTitle!("Write", path, theme, state.failureStatus ?? "failed"), safeWidth, { ellipsis: "…" });
    }
    if (state.status === "success") {
      const meta = state.metrics ? `${state.metrics.lineCount} ${state.metrics.lineCount === 1 ? "line" : "lines"}` : "";
      return agHeading({
        paint,
        status: "completed",
        verb: "Wrote",
        target: path,
        meta,
        width: safeWidth,
        targetIsPath: true,
      });
    }
    return agHeading({
      paint,
      status: started ? "running" : "pending",
      verb: started ? "Writing" : "Write",
      target: path,
      width: safeWidth,
      targetIsPath: true,
    });
  },

  successTitle(action: string, path: string, theme: Theme, stats?: { added: number; removed: number }): string {
    const paint = agPaint(theme);
    const verb = mapSuccessVerb(action);
    const badge = formatStatsBadge(theme, stats);
    const target = badge ? `${paint.fg("text", path)}  ${badge}` : paint.fg("text", path);
    const marker = paint.fg("success", "▸");
    const verbStyled = paint.bold(paint.fg("toolTitle", verb));
    return `${marker} ${verbStyled}  ${target}`;
  },

  failureTitle(action: string, path: string, theme: Theme, status: ToolFailureStatus): string {
    const paint = agPaint(theme);
    const verb = mapFailureVerb(action, status);
    const marker = status === "failed" ? paint.fg("error", "✕") : paint.fg("warning", "⊘");
    const verbStyled = paint.bold(paint.fg("toolTitle", verb));
    return `${marker} ${verbStyled}  ${paint.fg("text", path)}`;
  },

  notice(text: string, color, theme: Theme, width: number): string {
    const safeWidth = normalizeWidth(width);
    const paint = agPaint(theme);
    const rail = agRail(paint, safeWidth);
    const clean = text.trim() || "(error details unavailable)";
    return fitText(`${rail}${paint.fg(color, clean)}`, safeWidth, { ellipsis: "…" });
  },

  applied(theme: Theme, width: number): string {
    const safeWidth = normalizeWidth(width);
    const paint = agPaint(theme);
    return fitText(`${agRail(paint, safeWidth)}${paint.fg("dim", "Applied")}`, safeWidth, { ellipsis: "…" });
  },

  writeSummary(_path: string, lineCount: number, theme: Theme, width: number): string {
    const safeWidth = normalizeWidth(width);
    const paint = agPaint(theme);
    const label = `${lineCount} ${lineCount === 1 ? "line" : "lines"} written`;
    return fitText(`${agRail(paint, safeWidth)}${paint.fg("muted", label)}`, safeWidth, { ellipsis: "…" });
  },

  collapsedLines(tool, pureAddition): number {
    return tool === "write" && pureAddition ? 8 : 6;
  },

  diff: renderAntigravityDiff,
};
