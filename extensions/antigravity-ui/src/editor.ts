import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import { normalizeWidth, paintForeground } from "../../../shared/ui/layout.js";
import { ProfileEditor, type ProfileEditorOptions, tintFakeCursor } from "../../../shared/ui/profile-editor.js";
import {
  composeDivider,
  contextLabelVariants,
  thinkingLabelVariants,
  topLeftLabelVariants,
  type RuleStyle,
} from "./divider.js";
import { agPaint, fitText, type AgPainter } from "./palette.js";

const WIDE_PLACEHOLDER = "Ask anything · @ files · / commands · ! shell";
const SHORT_PLACEHOLDER = "Ask anything";
const FAKE_CURSOR_BLANK = "\x1b_pi:fc\x07 \x1b_pi:/fc\x07";

function draftStartsWithDoubleBang(lines: readonly string[]): boolean {
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (trimmed.length > 0) return trimmed.startsWith("!!");
  }
  return false;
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
  const glyph = paint.bold(paint.fg(bashMode ? "bashMode" : "accent", "▴"));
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

    const topRuleStyle: RuleStyle = bashMode
      ? "bash"
      : thinkingLevel === "max" && !paint.noColor
        ? "prism"
        : "normal";
    const bottomRuleStyle: RuleStyle = bashMode ? "bash" : "normal";

    const topDivider = composeDivider({
      width: safeWidth,
      left: topLeftLabelVariants(paint, { hiddenAbove, bashMode, noContextBash }),
      right: thinkingLabelVariants(paint, thinkingLevel),
      ruleStyle: topRuleStyle,
      paint,
    });

    const bottomLeft = hiddenBelow > 0
      ? [paint.fg("muted", `↓ ${hiddenBelow} more`), paint.fg("muted", `↓ ${hiddenBelow}`)]
      : [];
    const bottomDivider = composeDivider({
      width: safeWidth,
      left: bottomLeft,
      right: contextLabelVariants(paint, usage),
      ruleStyle: bottomRuleStyle,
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

    // Autocomplete menu rows remain unshifted so ProfileEditor.handleMouse aligns cleanly.
    for (let i = bottomBorderIndex + 1; i < lines.length; i++) {
      out.push(fitText(lines[i] ?? "", safeWidth, { pad: true }));
    }

    return out;
  }
}
