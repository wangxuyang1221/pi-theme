import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
  stripTerminalSequences,
  visibleWidth,
  type EditorTheme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { normalizeWidth, paintForeground } from "../../../shared/ui/layout.js";
import { ProfileEditor, type ProfileEditorOptions, tintFakeCursor } from "../../../shared/ui/profile-editor.js";
import {
  YIELD_GAP,
  compactThinkingMeter,
  composeDivider,
  renderHorizonBottomDivider,
  rightLabelStart,
  thinkingLabelVariants,
  topLeftLabelVariants,
  type RuleStyle,
} from "./divider.js";
import { agPaint, fitText, type AgPainter } from "./palette.js";
import { renderAntigravitySkillDropdown } from "./skill-ui.js";

const WIDE_PLACEHOLDER = "Ask anything · @ files · / commands · ! shell";
const SHORT_PLACEHOLDER = "Ask anything";
const FAKE_CURSOR_START = "\x1b_pi:fc\x07";
const FAKE_CURSOR_BLANK = "\x1b_pi:fc\x07 \x1b_pi:/fc\x07";

function draftStartsWithDoubleBang(lines: readonly string[]): boolean {
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (trimmed.length > 0) return trimmed.startsWith("!!");
  }
  return false;
}

/** Rightmost occupied column (exclusive) of a rendered host text row, including the cursor cell. */
function hostRowEnd(row: string): number {
  const textEnd = visibleWidth(stripTerminalSequences(row).trimEnd());
  const cursorIdx = row.indexOf(FAKE_CURSOR_START);
  if (cursorIdx < 0) return textEnd;
  const cursorEnd = visibleWidth(stripTerminalSequences(row.slice(0, cursorIdx))) + 1;
  return Math.max(textEnd, cursorEnd);
}

function injectPromptAndPlaceholder(
  hostLine: string,
  width: number,
  reserved: number,
  options: {
    paint: AgPainter;
    bashMode: boolean;
    showPlaceholder: boolean;
    paddingX: number;
  },
): string {
  const { paint, bashMode, showPlaceholder, paddingX } = options;
  const glyph = paint.bold(paint.fg(bashMode ? "bashMode" : "accent", ">"));
  const prefix = paddingX === 0 ? ` ${glyph} ` : ` ${glyph}`;
  const baseLine = `${prefix}${hostLine}`;

  if (!showPlaceholder) {
    return fitText(baseLine, width, { ellipsis: "…" });
  }

  const placeholder = width >= 80 ? WIDE_PLACEHOLDER : SHORT_PLACEHOLDER;
  const trimmed = baseLine.trimEnd();
  if (trimmed.includes(FAKE_CURSOR_BLANK)) {
    const first = paint.fg("dim", placeholder[0]!);
    const withFirst = trimmed.replace(FAKE_CURSOR_BLANK, `\x1b_pi:fc\x07${first}\x1b_pi:/fc\x07`);
    return fitText(`${withFirst}${paint.fg("dim", placeholder.slice(1))}`, width, { ellipsis: "…" });
  }

  const minCols = reserved + (paddingX > 0 ? 1 : 0);
  const gap = " ".repeat(Math.max(0, minCols - visibleWidth(trimmed)));
  return fitText(`${trimmed}${gap}${paint.fg("dim", placeholder)}`, width, { ellipsis: "…" });
}

export class AntigravityEditor extends ProfileEditor {
  private lastMenuHeaderRows = 0;
  private lastMenuItemCount = 0;

  constructor(
    tui: TUI,
    editorTheme: EditorTheme,
    hostKeybindings: KeybindingsManager,
    getTheme: () => Theme,
    onCopy?: () => void,
    onBashModeChange?: (bashMode: boolean) => void,
    editorOptions?: ProfileEditorOptions,
  ) {
    super(tui, editorTheme, hostKeybindings, getTheme, onCopy, onBashModeChange, {
      ...editorOptions,
      paddingX: editorOptions?.paddingX ?? 1,
    });
  }

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.y > this.lastBottomBorderIndex && (this.lastMenuHeaderRows > 0 || this.lastMenuItemCount > 0)) {
      const relY = event.y - (this.lastBottomBorderIndex + 1);
      if (event.type === "wheel") {
        return super.handleMouse({ ...event, y: this.lastBottomBorderIndex + 1 });
      }
      if (relY < this.lastMenuHeaderRows || relY >= this.lastMenuHeaderRows + this.lastMenuItemCount) {
        return { handled: true, focus: true };
      }
      return super.handleMouse({ ...event, y: event.y - this.lastMenuHeaderRows });
    }
    return super.handleMouse(event);
  }

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];

    const theme = this.getTheme();
    const paint = agPaint(theme);
    const paddingX = this.getEditorPaddingX(1);
    const reserved = safeWidth > 8 ? (paddingX === 0 ? 3 : 2) : 0;
    const { lines, bottomBorderIndex, hiddenAbove, hiddenBelow } = this.renderFrameWithLeftReserve(
      safeWidth,
      reserved,
    );

    const empty = this.isEmptyDraft();
    const bashMode = this.isBashDraft();
    const noContextBash = bashMode && draftStartsWithDoubleBang(this.getLines());
    const thinkingLevel = this.getThinkingLevel();
    const usage = this.getContextUsage();

    const firstRowEnd = empty || bottomBorderIndex <= 1 ? 0 : reserved + hostRowEnd(lines[1] ?? "");
    const lastRowEnd = empty || bottomBorderIndex <= 1 ? 0 : reserved + hostRowEnd(lines[bottomBorderIndex - 1] ?? "");
    this.composerLayout = { width: safeWidth, lastRowEnd, empty };

    const thinkFull = thinkingLabelVariants(paint, thinkingLevel);
    const topCrowded = !empty && thinkFull.length > 0
      && firstRowEnd > rightLabelStart(safeWidth, thinkFull[0]!) - YIELD_GAP;
    let thinkRight = thinkFull;
    if (topCrowded) {
      const meter = compactThinkingMeter(paint, thinkingLevel);
      thinkRight = meter ? [meter] : [];
    }

    const topRuleStyle: RuleStyle = bashMode
      ? "bash"
      : thinkingLevel === "max" && !paint.noColor
        ? "prism"
        : "normal";

    const topDivider = composeDivider({
      width: safeWidth,
      left: topLeftLabelVariants(paint, { hiddenAbove, bashMode, noContextBash }),
      right: thinkRight,
      ruleStyle: topRuleStyle,
      paint,
    });

    const bottomLeft = hiddenBelow > 0
      ? [paint.fg("muted", `↓ ${hiddenBelow} more`), paint.fg("muted", `↓ ${hiddenBelow}`)]
      : [];
    const bottomDivider = renderHorizonBottomDivider({
      width: safeWidth,
      left: bottomLeft,
      usage,
      bashMode,
      lastRowEnd,
      empty,
      paint,
    });

    const out: string[] = [topDivider];
    const textFg = paint.noColor ? "" : theme.getFgAnsi("text");
    const tintCursor = bashMode && !this.showsHardwareCursor() && !paint.noColor;
    const continuationPrefix = reserved > 0 ? " ".repeat(reserved) : "";

    for (let i = 1; i < bottomBorderIndex; i++) {
      let row = lines[i] ?? "";
      if (i === 1 && reserved > 0) {
        row = injectPromptAndPlaceholder(row, safeWidth, reserved, {
          paint,
          bashMode,
          showPlaceholder: empty && !bashMode,
          paddingX,
        });
      } else {
        row = fitText(`${continuationPrefix}${row}`, safeWidth, { ellipsis: "…" });
      }
      if (tintCursor) {
        row = tintFakeCursor(row, (cell) => paint.fg("bashMode", cell));
      }
      if (textFg) {
        row = paintForeground(row, textFg);
      }
      out.push(row);
    }

    out.push(bottomDivider);

    const acView = this.getGuardedAutocompleteView();
    const customMenu = acView ? renderAntigravitySkillDropdown(acView, safeWidth, theme) : undefined;
    if (customMenu) {
      this.lastMenuHeaderRows = customMenu.headerRows;
      this.lastMenuItemCount = customMenu.itemCount;
      for (const line of customMenu.lines) {
        out.push(line);
      }
    } else {
      this.lastMenuHeaderRows = 0;
      this.lastMenuItemCount = 0;
      // Autocomplete menu rows remain unshifted so ProfileEditor.handleMouse aligns cleanly.
      for (let i = bottomBorderIndex + 1; i < lines.length; i++) {
        out.push(fitText(lines[i] ?? "", safeWidth, { pad: true }));
      }
    }

    return out;
  }
}
