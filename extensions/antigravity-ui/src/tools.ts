import { getLanguageFromPath, type Theme } from "@earendil-works/pi-coding-agent";
import {
  fastVisibleWidth,
  normalizeWidth,
  paintFittedBackground,
  paintForeground,
  wrapSingleLineFast,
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
import { agPaint, fitText, fitTextNoColor, getStaticThemeToken, measureWidth } from "./palette.js";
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
  const noColor = paint.noColor;
  const rail = agRail(paint, safeWidth);
  const railW = agRailWidth(safeWidth);
  const rightRoom = Math.max(1, safeWidth - railW);
  const numWidth = getDisplayLineNumberWidth(view.allLines);
  const language = getLanguageFromPath(view.path);
  const codeFg = noColor ? "" : view.theme.getFgAnsi("toolDiffContext");
  const addBg = noColor ? "" : view.theme.getBgAnsi("toolSuccessBg");
  const removeBg = noColor ? "" : view.theme.getBgAnsi("toolErrorBg");

  // Hoist per-line invariant paints and prefixes out of the diff loop.
  const addSign = paint.fg("toolDiffAdded", "+");
  const removeSign = paint.fg("toolDiffRemoved", "-");
  const blankNum = " ".repeat(numWidth);
  let hunkRow: string | undefined;

  let dimOpen = "";
  let dimClose = "";
  let fastDim = false;
  if (!noColor && getStaticThemeToken(view.theme) !== undefined) {
    const sample = view.theme.fg("dim", "x");
    const xIdx = sample.indexOf("x");
    if (xIdx >= 0) {
      dimOpen = sample.slice(0, xIdx);
      dimClose = sample.slice(xIdx + 1);
      fastDim = true;
    }
  }

  const prefixCols = numWidth + 4; // num + " " + sign + "  "
  const codeRoom = Math.max(1, rightRoom - prefixCols);
  const exactRoomFits = rightRoom > prefixCols && codeRoom >= 2;
  const contPrefix = view.expanded ? " ".repeat(prefixCols) : "";

  const out: string[] = [];
  const visible = view.visible;
  for (let i = 0; i < visible.length; i++) {
    const line = visible[i]!;
    if (line.kind === "hunk") {
      if (hunkRow === undefined) {
        hunkRow = fitTextNoColor(`${rail}${" ".repeat(numWidth + 2)}${paint.fg("dim", "⋯")}`, safeWidth, noColor, { ellipsis: "…" });
      }
      out.push(hunkRow);
      continue;
    }

    const lineNumStr = line.lineNumber === undefined
      ? blankNum
      : String(line.lineNumber).padStart(numWidth);
    const numStyled = noColor
      ? lineNumStr
      : fastDim
        ? `${dimOpen}${lineNumStr}${dimClose}`
        : paint.fg("dim", lineNumStr);
    const signStyled = line.kind === "added"
      ? addSign
      : line.kind === "removed"
        ? removeSign
        : " ";
    const bg = line.kind === "added" ? addBg : line.kind === "removed" ? removeBg : "";

    const rawCode = noColor
      ? line.text
      : (view.highlighted[i] ?? line.highlightedText ?? (language ? highlightDiffLine(line.text, language) : line.text));
    const styledCode = codeFg ? paintForeground(rawCode, codeFg) : rawCode;

    if (!view.expanded) {
      if (exactRoomFits) {
        const codeW = fastVisibleWidth(styledCode);
        if (codeW >= 0 && codeW <= codeRoom) {
          if (!bg) {
            if (!noColor || !styledCode.includes("\x1b")) {
              out.push(`${rail}${numStyled} ${signStyled}  ${styledCode}`);
              continue;
            }
          } else {
            const padSpaces = codeW < codeRoom ? " ".repeat(codeRoom - codeW) : "";
            out.push(`${rail}${paintFittedBackground(`${numStyled} ${signStyled}  ${styledCode}${padSpaces}`, bg)}`);
            continue;
          }
        }
      }
      const rowRight = fitTextNoColor(`${numStyled} ${signStyled}  ${styledCode}`, rightRoom, noColor, {
        ellipsis: "…",
        pad: Boolean(bg),
      });
      const paintedRight = bg ? paintFittedBackground(rowRight, bg) : rowRight;
      out.push(`${rail}${paintedRight}`);
    } else {
      const wrapped = wrapSingleLineFast(styledCode, codeRoom);
      const partCount = wrapped.length;
      if (partCount === 0) {
        if (exactRoomFits) {
          if (!bg) {
            out.push(`${rail}${numStyled} ${signStyled}  `);
          } else {
            out.push(`${rail}${paintFittedBackground(`${numStyled} ${signStyled}  ${" ".repeat(codeRoom)}`, bg)}`);
          }
        } else {
          const rowRight = fitTextNoColor(`${numStyled} ${signStyled}  `, rightRoom, noColor, {
            ellipsis: "…",
            pad: Boolean(bg),
          });
          out.push(`${rail}${bg ? paintFittedBackground(rowRight, bg) : rowRight}`);
        }
      } else {
        for (let partIdx = 0; partIdx < partCount; partIdx++) {
          const prefix = partIdx === 0 ? `${numStyled} ${signStyled}  ` : contPrefix;
          const chunk = wrapped[partIdx]!;
          if (exactRoomFits) {
            if (!bg) {
              if (!noColor || !chunk.includes("\x1b")) {
                out.push(`${rail}${prefix}${chunk}`);
                continue;
              }
            } else {
              const chunkW = measureWidth(chunk);
              if (chunkW <= codeRoom) {
                const padSpaces = chunkW < codeRoom ? " ".repeat(codeRoom - chunkW) : "";
                out.push(`${rail}${paintFittedBackground(`${prefix}${chunk}${padSpaces}`, bg)}`);
                continue;
              }
            }
          }
          const rowRight = fitTextNoColor(`${prefix}${chunk}`, rightRoom, noColor, {
            ellipsis: "…",
            pad: Boolean(bg),
          });
          const paintedRight = bg ? paintFittedBackground(rowRight, bg) : rowRight;
          out.push(`${rail}${paintedRight}`);
        }
      }
    }
  }

  if (!view.expanded) {
    const hidden = countHiddenSourceLines(view.allLines, visible);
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
      return this.failureTitle!("Write", path, theme, state.failureStatus ?? "failed");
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
    return fitTextNoColor(`${rail}${paint.fg(color, clean)}`, safeWidth, paint.noColor, { ellipsis: "…" });
  },

  applied(theme: Theme, width: number): string {
    const safeWidth = normalizeWidth(width);
    const paint = agPaint(theme);
    return fitTextNoColor(`${agRail(paint, safeWidth)}${paint.fg("dim", "Applied")}`, safeWidth, paint.noColor, { ellipsis: "…" });
  },

  writeSummary(_path: string, lineCount: number, theme: Theme, width: number): string {
    const safeWidth = normalizeWidth(width);
    const paint = agPaint(theme);
    const label = `${lineCount} ${lineCount === 1 ? "line" : "lines"} written`;
    return fitTextNoColor(`${agRail(paint, safeWidth)}${paint.fg("muted", label)}`, safeWidth, paint.noColor, { ellipsis: "…" });
  },

  collapsedLines(tool, pureAddition): number {
    return tool === "write" && pureAddition ? 8 : 6;
  },

  diff: renderAntigravityDiff,
};
