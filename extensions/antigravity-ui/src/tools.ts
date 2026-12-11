import { getLanguageFromPath, type Theme } from "@earendil-works/pi-coding-agent";
import {
  fastVisibleWidth,
  measureVisibleWidth,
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
  type DisplayDiffLine,
  type EditState,
  type SourceLineCount,
  type ToolLayout,
  type WriteState,
} from "../../../shared/ui/native-tools.js";
import { getThemeMemoToken } from "../../../shared/ui/theme-fingerprint.js";
import type { ToolFailureStatus } from "../../../shared/ui/tool-status.js";
import { renderAntigravityBashGroup } from "./bash-layout.js";
import {
  ELLIPSIS_OPT,
  PAD_ELLIPSIS_OPT,
  agPaint,
  fitText,
  fitTextNoColor,
  getPlainFgWrap,
  spaces,
} from "./palette.js";
import { renderAntigravityReadGroup } from "./read-layout.js";
import { agHeading, agRail, agRailWidth, agTruncationRow } from "./tool-grammar.js";

const DIFF_THEME_SLOT_LIMIT = 2;

interface DiffPreparedEntry {
  readonly line: DisplayDiffLine;
  readonly rawCode: string;
  readonly rowPrefix: string;
  readonly styledCode: string;
  readonly codeW: number;
  // Lazy flags: -1 = unknown, 0 = false, 1 = true.
  hasReset: number;
  hasEsc: number;
}

interface DiffThemePrepSlot {
  readonly noColor: boolean;
  readonly themeToken: object | null;
  readonly codeFg: string;
  readonly prefixHasReset: boolean;
  readonly entries: (DiffPreparedEntry | undefined)[];
}

interface DiffAllLinesPrep {
  readonly numWidth: number;
  readonly blankNum: string;
  readonly slots: DiffThemePrepSlot[];
}

const diffPrepByAllLines = new WeakMap<readonly DisplayDiffLine[], DiffAllLinesPrep>();

function hasAnsiReset(text: string): boolean {
  let pos = text.indexOf("\x1b[");
  const len = text.length;
  while (pos !== -1) {
    if (pos + 2 < len) {
      const c2 = text.charCodeAt(pos + 2);
      if (c2 === 0x6d) return true; // \x1b[m
      if (c2 === 0x30 && pos + 3 < len && text.charCodeAt(pos + 3) === 0x6d) return true; // \x1b[0m
    }
    pos = text.indexOf("\x1b[", pos + 2);
  }
  return false;
}

function getDiffAllLinesPrep(allLines: readonly DisplayDiffLine[]): DiffAllLinesPrep {
  let prep = diffPrepByAllLines.get(allLines);
  if (!prep) {
    const numWidth = getDisplayLineNumberWidth(allLines);
    prep = {
      numWidth,
      blankNum: spaces(numWidth),
      slots: [],
    };
    diffPrepByAllLines.set(allLines, prep);
  }
  return prep;
}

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
  const themeToken = noColor ? null : getThemeMemoToken(view.theme);
  const rail = agRail(paint, safeWidth);
  const railW = agRailWidth(safeWidth);
  const rightRoom = Math.max(1, safeWidth - railW);
  const prep = getDiffAllLinesPrep(view.allLines);
  const numWidth = prep.numWidth;
  const blankNum = prep.blankNum;
  const language = getLanguageFromPath(view.path);
  const codeFg = noColor ? "" : view.theme.getFgAnsi("toolDiffContext");
  const addBg = noColor ? "" : view.theme.getBgAnsi("toolSuccessBg");
  const removeBg = noColor ? "" : view.theme.getBgAnsi("toolErrorBg");

  // Hoist per-line invariant paints and prefixes out of the diff loop.
  const addSign = paint.fg("toolDiffAdded", "+");
  const removeSign = paint.fg("toolDiffRemoved", "-");
  let hunkRow: string | undefined;

  let dimOpen = "";
  let dimClose = "";
  let fastDim = false;
  if (!noColor && themeToken) {
    const wrap = getPlainFgWrap(view.theme, "dim", themeToken);
    if (wrap) {
      dimOpen = wrap.open;
      dimClose = wrap.close;
      fastDim = true;
    }
  }

  let themeSlot: DiffThemePrepSlot | undefined;
  if (themeToken !== undefined) {
    for (let s = 0; s < prep.slots.length; s++) {
      const candidate = prep.slots[s]!;
      if (
        candidate.noColor === noColor
        && candidate.themeToken === themeToken
        && candidate.codeFg === codeFg
      ) {
        themeSlot = candidate;
        break;
      }
    }
    if (!themeSlot) {
      const prefixHasReset = !noColor && (
        hasAnsiReset(dimOpen)
        || hasAnsiReset(dimClose)
        || hasAnsiReset(addSign)
        || hasAnsiReset(removeSign)
      );
      themeSlot = {
        noColor,
        themeToken,
        codeFg,
        prefixHasReset,
        entries: new Array<DiffPreparedEntry | undefined>(view.allLines.length),
      };
      if (prep.slots.length >= DIFF_THEME_SLOT_LIMIT) {
        prep.slots.shift();
      }
      prep.slots.push(themeSlot);
    }
  }

  const prefixCols = numWidth + 4; // num + " " + sign + "  "
  const codeRoom = Math.max(1, rightRoom - prefixCols);
  const exactRoomFits = rightRoom > prefixCols && codeRoom >= 2;
  const contPrefix = view.expanded ? spaces(prefixCols) : "";
  const prefixHasReset = themeSlot
    ? themeSlot.prefixHasReset
    : (!noColor && (hasAnsiReset(addSign) || hasAnsiReset(removeSign)));

  const visible = view.visible;
  const out: string[] = [];

  for (let i = 0; i < visible.length; i++) {
    const line = visible[i]!;
    if (line.kind === "hunk") {
      if (hunkRow === undefined) {
        hunkRow = fitTextNoColor(`${rail}${spaces(numWidth + 2)}${paint.fg("dim", "⋯")}`, safeWidth, noColor, ELLIPSIS_OPT);
      }
      out.push(hunkRow);
      continue;
    }

    const bg = line.kind === "added" ? addBg : line.kind === "removed" ? removeBg : "";
    const rawCode = noColor
      ? line.text
      : (view.highlighted[i] ?? line.highlightedText ?? (language ? highlightDiffLine(line.text, language) : line.text));

    let entry = themeSlot !== undefined ? themeSlot.entries[i] : undefined;
    if (entry === undefined || entry.line !== line || entry.rawCode !== rawCode) {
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
      const rowPrefix = `${numStyled} ${signStyled}  `;
      const styledCode = codeFg ? paintForeground(rawCode, codeFg) : rawCode;
      const codeW = fastVisibleWidth(styledCode);
      entry = {
        line,
        rawCode,
        rowPrefix,
        styledCode,
        codeW,
        hasReset: -1,
        hasEsc: -1,
      };
      if (themeSlot !== undefined) {
        themeSlot.entries[i] = entry;
      }
    }

    const rowPrefix = entry.rowPrefix;
    const styledCode = entry.styledCode;
    const codeW = entry.codeW;

    // Unified single-line fast path for BOTH collapsed and expanded diffs when the line fits
    // in `codeRoom`: skips `wrapSingleLineFast`, redundant `fitToWidth`, and reset scanning.
    if (exactRoomFits && codeW >= 0 && codeW <= codeRoom) {
      if (!bg) {
        if (!noColor) {
          out.push(`${rail}${rowPrefix}${styledCode}`);
          continue;
        }
        if (entry.hasEsc === -1) entry.hasEsc = styledCode.includes("\x1b") ? 1 : 0;
        if (entry.hasEsc === 0) {
          out.push(`${rail}${rowPrefix}${styledCode}`);
          continue;
        }
      } else {
        const padSpaces = codeW < codeRoom ? spaces(codeRoom - codeW) : "";
        if (entry.hasReset === -1) entry.hasReset = hasAnsiReset(styledCode) ? 1 : 0;
        if (!prefixHasReset && entry.hasReset === 0) {
          out.push(`${rail}${bg}${rowPrefix}${styledCode}${padSpaces}\x1b[49m`);
        } else {
          out.push(`${rail}${paintFittedBackground(`${rowPrefix}${styledCode}${padSpaces}`, bg)}`);
        }
        continue;
      }
    }

    if (!view.expanded) {
      const fitOpt = bg ? PAD_ELLIPSIS_OPT : ELLIPSIS_OPT;
      const rowRight = fitTextNoColor(`${rowPrefix}${styledCode}`, rightRoom, noColor, fitOpt);
      const paintedRight = bg ? paintFittedBackground(rowRight, bg) : rowRight;
      out.push(`${rail}${paintedRight}`);
    } else {
      const wrapped = wrapSingleLineFast(styledCode, codeRoom);
      const partCount = wrapped.length;
      if (partCount === 0) {
        if (exactRoomFits) {
          if (!bg) {
            out.push(`${rail}${rowPrefix}`);
          } else if (!prefixHasReset) {
            out.push(`${rail}${bg}${rowPrefix}${spaces(codeRoom)}\x1b[49m`);
          } else {
            out.push(`${rail}${paintFittedBackground(`${rowPrefix}${spaces(codeRoom)}`, bg)}`);
          }
        } else {
          const fitOpt = bg ? PAD_ELLIPSIS_OPT : ELLIPSIS_OPT;
          const rowRight = fitTextNoColor(rowPrefix, rightRoom, noColor, fitOpt);
          out.push(`${rail}${bg ? paintFittedBackground(rowRight, bg) : rowRight}`);
        }
      } else {
        const fitOpt = bg ? PAD_ELLIPSIS_OPT : ELLIPSIS_OPT;
        let knownNoReset = false;
        if (bg) {
          if (entry.hasReset === -1) entry.hasReset = hasAnsiReset(styledCode) ? 1 : 0;
          knownNoReset = entry.hasReset === 0;
        }
        for (let partIdx = 0; partIdx < partCount; partIdx++) {
          const prefix = partIdx === 0 ? rowPrefix : contPrefix;
          const chunk = wrapped[partIdx]!;
          if (exactRoomFits) {
            if (!bg) {
              if (!noColor || !chunk.includes("\x1b")) {
                out.push(`${rail}${prefix}${chunk}`);
                continue;
              }
            } else {
              const chunkW = measureVisibleWidth(chunk);
              if (chunkW <= codeRoom) {
                const padSpaces = chunkW < codeRoom ? spaces(codeRoom - chunkW) : "";
                if (knownNoReset && (!prefixHasReset || partIdx > 0)) {
                  out.push(`${rail}${bg}${prefix}${chunk}${padSpaces}\x1b[49m`);
                } else {
                  out.push(`${rail}${paintFittedBackground(`${prefix}${chunk}${padSpaces}`, bg)}`);
                }
                continue;
              }
            }
          }
          const rowRight = fitTextNoColor(`${prefix}${chunk}`, rightRoom, noColor, fitOpt);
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
  const hasAdded = stats.added > 0;
  const hasRemoved = stats.removed > 0;
  if (hasAdded && hasRemoved) {
    return `${paint.fg("toolDiffAdded", `+${stats.added}`)} ${paint.fg("toolDiffRemoved", `-${stats.removed}`)}`;
  }
  if (hasAdded) return paint.fg("toolDiffAdded", `+${stats.added}`);
  if (hasRemoved) return paint.fg("toolDiffRemoved", `-${stats.removed}`);
  return "";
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
    if (state.settledTitle) return fitText(state.settledTitle, normalizeWidth(width), ELLIPSIS_OPT);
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
    if (state.settledTitle) return fitText(state.settledTitle, safeWidth, ELLIPSIS_OPT);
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
    return fitTextNoColor(`${rail}${paint.fg(color, clean)}`, safeWidth, paint.noColor, ELLIPSIS_OPT);
  },

  applied(theme: Theme, width: number): string {
    const safeWidth = normalizeWidth(width);
    const paint = agPaint(theme);
    return fitTextNoColor(`${agRail(paint, safeWidth)}${paint.fg("dim", "Applied")}`, safeWidth, paint.noColor, ELLIPSIS_OPT);
  },

  writeSummary(_path: string, lineCount: number, theme: Theme, width: number): string {
    const safeWidth = normalizeWidth(width);
    const paint = agPaint(theme);
    const label = `${lineCount} ${lineCount === 1 ? "line" : "lines"} written`;
    return fitTextNoColor(`${agRail(paint, safeWidth)}${paint.fg("muted", label)}`, safeWidth, paint.noColor, ELLIPSIS_OPT);
  },

  collapsedLines(tool, pureAddition): number {
    return tool === "write" && pureAddition ? 8 : 6;
  },

  diff: renderAntigravityDiff,
};
