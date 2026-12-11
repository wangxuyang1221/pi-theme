import type { ContextUsage, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { measureVisibleWidth, normalizeWidth, paintForeground } from "../../../shared/ui/layout.js";
import { ProfileEditor, type ProfileEditorOptions, tintFakeCursor } from "../../../shared/ui/profile-editor.js";
import { getThemeMemoToken } from "../../../shared/ui/theme-fingerprint.js";
import {
  composeDivider,
  contextLabelVariants,
  thinkingLabelVariants,
  topLeftLabelVariants,
  type RuleStyle,
} from "./divider.js";
import {
  ELLIPSIS_OPT,
  PAD_OPT,
  THINKING_LEVEL_ORDER,
  agPaint,
  colorModeOf,
  fitTextNoColor,
  isNoColor,
  spaces,
  thinkingTokenOf,
  type AgPainter,
  type ColorMode,
} from "./palette.js";

const WIDE_PLACEHOLDER = "Ask anything · @ files · / commands · ! shell";
const SHORT_PLACEHOLDER = "Ask anything";
const FAKE_CURSOR_BLANK = "\x1b_pi:fc\x07 \x1b_pi:/fc\x07";
const CONT_ROW_CACHE_LIMIT = 256;

function draftStartsWithDoubleBang(lines: readonly string[]): boolean {
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trimStart();
    if (trimmed.length > 0) return trimmed.startsWith("!!");
  }
  return false;
}

function liveTopDividerThemeKey(theme: Theme, colorMode: ColorMode, thinkingLevel: string): string {
  const normalized = thinkingLevel.trim() || "off";
  const wordToken = normalized === "off" ? "dim" : thinkingTokenOf(normalized);
  let out = `${colorMode}\0${theme.fg("border", "x")}\0${theme.fg("bashMode", "x")}\0${theme.fg("dim", "x")}\0${theme.fg("muted", "x")}\0${theme.fg("borderMuted", "x")}\0${theme.fg(wordToken, "x")}\0${theme.bold("x")}`;
  for (let i = 0; i < THINKING_LEVEL_ORDER.length; i++) {
    out += `\0${theme.fg(thinkingTokenOf(THINKING_LEVEL_ORDER[i]!), "x")}`;
  }
  return out;
}

function liveBottomDividerThemeKey(theme: Theme, colorMode: ColorMode): string {
  return `${colorMode}\0${theme.fg("border", "x")}\0${theme.fg("bashMode", "x")}\0${theme.fg("dim", "x")}\0${theme.fg("muted", "x")}\0${theme.fg("warning", "x")}\0${theme.fg("error", "x")}`;
}

function liveDraftRowThemeKey(theme: Theme, colorMode: ColorMode, textFg: string): string {
  return `${colorMode}\0${textFg}\0${theme.fg("bashMode", "x")}\0${theme.fg("accent", "x")}\0${theme.fg("dim", "x")}\0${theme.bold("x")}`;
}

function injectPromptAndPlaceholder(
  hostLine: string,
  width: number,
  reserved: number,
  promptPrefix: string,
  showPlaceholder: boolean,
  paddingX: number,
  noColor: boolean,
  getPaint: () => AgPainter,
): string {
  const baseLine = `${promptPrefix}${hostLine}`;

  if (!showPlaceholder) {
    return fitTextNoColor(baseLine, width, noColor, ELLIPSIS_OPT);
  }

  const paint = getPaint();
  const placeholder = width >= 80 ? WIDE_PLACEHOLDER : SHORT_PLACEHOLDER;
  const trimmed = baseLine.trimEnd();
  if (trimmed.includes(FAKE_CURSOR_BLANK)) {
    const first = paint.fg("dim", placeholder[0]!);
    const withFirst = trimmed.replace(FAKE_CURSOR_BLANK, `\x1b_pi:fc\x07${first}\x1b_pi:/fc\x07`);
    return fitTextNoColor(`${withFirst}${paint.fg("dim", placeholder.slice(1))}`, width, noColor, ELLIPSIS_OPT);
  }

  const minCols = reserved + (paddingX > 0 ? 1 : 0);
  const gap = spaces(minCols - measureVisibleWidth(trimmed));
  return fitTextNoColor(`${trimmed}${gap}${paint.fg("dim", placeholder)}`, width, noColor, ELLIPSIS_OPT);
}

interface CachedTopDivider {
  width: number;
  hiddenAbove: number;
  bashMode: boolean;
  noContextBash: boolean;
  thinkingLevel: string;
  noColor: boolean;
  colorMode: ColorMode;
  themeToken: object | null | undefined;
  liveThemeKey: string;
  value: string;
}

interface CachedBottomDivider {
  width: number;
  hiddenBelow: number;
  bashMode: boolean;
  hasUsage: boolean;
  usageTokens: number | null;
  usageWindow: number;
  usagePercent: number | null;
  noColor: boolean;
  colorMode: ColorMode;
  themeToken: object | null | undefined;
  liveThemeKey: string;
  value: string;
}

interface CachedDraftRows {
  width: number;
  reserved: number;
  paddingX: number;
  bashMode: boolean;
  empty: boolean;
  tintCursor: boolean;
  textFg: string;
  noColor: boolean;
  colorMode: ColorMode;
  themeToken: object | null | undefined;
  liveThemeKey: string;
  promptPrefix: string;
  promptRowRaw: string | undefined;
  promptRowPainted: string;
  contRows: Map<string, string>;
}

interface CachedEditorFrame {
  frame: object;
  width: number;
  reserved: number;
  paddingX: number;
  empty: boolean;
  bashMode: boolean;
  noContextBash: boolean;
  thinkingLevel: string;
  hasUsage: boolean;
  usageTokens: number | null;
  usageWindow: number;
  usagePercent: number | null;
  showsHardwareCursor: boolean;
  noColor: boolean;
  colorMode: ColorMode;
  themeToken: object | null | undefined;
  out: string[];
}

export class AntigravityEditor extends ProfileEditor {
  private cachedFrame?: CachedEditorFrame;
  private cachedTopDivider?: CachedTopDivider;
  private cachedBottomDivider?: CachedBottomDivider;
  private cachedRows?: CachedDraftRows;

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

  override invalidate(): void {
    this.cachedFrame = undefined;
    this.cachedTopDivider = undefined;
    this.cachedBottomDivider = undefined;
    this.cachedRows = undefined;
    super.invalidate();
  }

  private getTopDivider(
    safeWidth: number,
    hiddenAbove: number,
    bashMode: boolean,
    noContextBash: boolean,
    thinkingLevel: string,
    theme: Theme,
    getPaint: () => AgPainter,
    noColor: boolean,
    colorMode: ColorMode,
    themeToken: object | null | undefined,
  ): string {
    const liveThemeKey = themeToken === undefined ? liveTopDividerThemeKey(theme, colorMode, thinkingLevel) : "";
    const prev = this.cachedTopDivider;
    if (
      prev !== undefined
      && prev.width === safeWidth
      && prev.hiddenAbove === hiddenAbove
      && prev.bashMode === bashMode
      && prev.noContextBash === noContextBash
      && prev.thinkingLevel === thinkingLevel
      && prev.noColor === noColor
      && prev.themeToken === themeToken
      && (themeToken !== undefined || (prev.colorMode === colorMode && prev.liveThemeKey === liveThemeKey))
    ) {
      return prev.value;
    }

    const paint = getPaint();
    const topRuleStyle: RuleStyle = bashMode
      ? "bash"
      : thinkingLevel === "max" && !noColor
        ? "prism"
        : "normal";

    const value = composeDivider({
      width: safeWidth,
      left: topLeftLabelVariants(paint, { hiddenAbove, bashMode, noContextBash }),
      right: thinkingLabelVariants(paint, thinkingLevel),
      ruleStyle: topRuleStyle,
      paint,
    });

    this.cachedTopDivider = {
      width: safeWidth,
      hiddenAbove,
      bashMode,
      noContextBash,
      thinkingLevel,
      noColor,
      colorMode,
      themeToken,
      liveThemeKey,
      value,
    };
    return value;
  }

  private getBottomDivider(
    safeWidth: number,
    hiddenBelow: number,
    bashMode: boolean,
    usage: ContextUsage | undefined,
    hasUsage: boolean,
    usageTokens: number | null,
    usageWindow: number,
    usagePercent: number | null,
    theme: Theme,
    getPaint: () => AgPainter,
    noColor: boolean,
    colorMode: ColorMode,
    themeToken: object | null | undefined,
  ): string {
    const liveThemeKey = themeToken === undefined ? liveBottomDividerThemeKey(theme, colorMode) : "";
    const prev = this.cachedBottomDivider;
    if (
      prev !== undefined
      && prev.width === safeWidth
      && prev.hiddenBelow === hiddenBelow
      && prev.bashMode === bashMode
      && prev.hasUsage === hasUsage
      && prev.usageTokens === usageTokens
      && prev.usageWindow === usageWindow
      && Object.is(prev.usagePercent, usagePercent)
      && prev.noColor === noColor
      && prev.themeToken === themeToken
      && (themeToken !== undefined || (prev.colorMode === colorMode && prev.liveThemeKey === liveThemeKey))
    ) {
      return prev.value;
    }

    const paint = getPaint();
    const bottomRuleStyle: RuleStyle = bashMode ? "bash" : "normal";
    const bottomLeft = hiddenBelow > 0
      ? [paint.fg("muted", `↓ ${hiddenBelow} more`), paint.fg("muted", `↓ ${hiddenBelow}`)]
      : [];
    const value = composeDivider({
      width: safeWidth,
      left: bottomLeft,
      right: contextLabelVariants(paint, usage),
      ruleStyle: bottomRuleStyle,
      paint,
    });

    this.cachedBottomDivider = {
      width: safeWidth,
      hiddenBelow,
      bashMode,
      hasUsage,
      usageTokens,
      usageWindow,
      usagePercent,
      noColor,
      colorMode,
      themeToken,
      liveThemeKey,
      value,
    };
    return value;
  }

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];

    const paddingX = this.getEditorPaddingX(1);
    const reserved = safeWidth > 8 ? (paddingX === 0 ? 3 : 2) : 0;
    const frame = this.renderFrameWithLeftReserve(safeWidth, reserved);
    const { lines, bottomBorderIndex, hiddenAbove, hiddenBelow } = frame;

    const theme = this.getTheme();
    const noColor = isNoColor();
    const themeToken = noColor ? null : getThemeMemoToken(theme);

    const empty = this.isEmptyDraft();
    const bashMode = this.isBashDraft();
    let noContextBash = false;
    if (bashMode) {
      const rawState = (this as unknown as { state?: { lines?: readonly string[] } }).state;
      noContextBash = draftStartsWithDoubleBang(rawState?.lines ?? this.getLines());
    }
    const thinkingLevel = this.getThinkingLevel();
    const usage = this.getContextUsage();
    const hasUsage = usage !== undefined;
    const usageTokens = hasUsage ? usage.tokens : null;
    const usageWindow = hasUsage ? usage.contextWindow : 0;
    const usagePercent = hasUsage ? usage.percent : null;
    const showsHardwareCursor = this.showsHardwareCursor();
    const showingAutocomplete = this.isShowingAutocomplete();

    const cached = this.cachedFrame;
    if (
      !showingAutocomplete
      && cached !== undefined
      && themeToken !== undefined
      && cached.frame === frame
      && cached.width === safeWidth
      && cached.reserved === reserved
      && cached.paddingX === paddingX
      && cached.empty === empty
      && cached.bashMode === bashMode
      && cached.noContextBash === noContextBash
      && cached.thinkingLevel === thinkingLevel
      && cached.hasUsage === hasUsage
      && cached.usageTokens === usageTokens
      && cached.usageWindow === usageWindow
      && Object.is(cached.usagePercent, usagePercent)
      && cached.showsHardwareCursor === showsHardwareCursor
      && cached.noColor === noColor
      && cached.themeToken === themeToken
    ) {
      return cached.out;
    }

    const colorMode: ColorMode = noColor
      ? "truecolor"
      : (themeToken !== undefined && cached !== undefined && cached.themeToken === themeToken
        ? cached.colorMode
        : colorModeOf(theme));
    let paintCache: AgPainter | undefined;
    const getPaint = (): AgPainter => (paintCache ??= agPaint(theme));

    const topDivider = this.getTopDivider(
      safeWidth,
      hiddenAbove,
      bashMode,
      noContextBash,
      thinkingLevel,
      theme,
      getPaint,
      noColor,
      colorMode,
      themeToken,
    );
    const bottomDivider = this.getBottomDivider(
      safeWidth,
      hiddenBelow,
      bashMode,
      usage,
      hasUsage,
      usageTokens,
      usageWindow,
      usagePercent,
      theme,
      getPaint,
      noColor,
      colorMode,
      themeToken,
    );

    const tintCursor = bashMode && !showsHardwareCursor && !noColor;
    const continuationPrefix = reserved === 2 ? "  " : reserved === 3 ? "   " : reserved > 0 ? spaces(reserved) : "";

    let rowCache = this.cachedRows;
    const reuseStaticRowTheme = themeToken !== undefined && rowCache !== undefined && rowCache.themeToken === themeToken && rowCache.noColor === noColor;
    const textFg = noColor ? "" : (reuseStaticRowTheme ? rowCache!.textFg : theme.getFgAnsi("text"));
    const liveRowKey = themeToken === undefined ? liveDraftRowThemeKey(theme, colorMode, textFg) : "";

    if (
      rowCache === undefined
      || rowCache.width !== safeWidth
      || rowCache.reserved !== reserved
      || rowCache.paddingX !== paddingX
      || rowCache.bashMode !== bashMode
      || rowCache.empty !== empty
      || rowCache.tintCursor !== tintCursor
      || rowCache.textFg !== textFg
      || rowCache.noColor !== noColor
      || rowCache.themeToken !== themeToken
      || (themeToken === undefined && (rowCache.colorMode !== colorMode || rowCache.liveThemeKey !== liveRowKey))
    ) {
      const paint = getPaint();
      const glyph = paint.bold(paint.fg(bashMode ? "bashMode" : "accent", "▴"));
      const promptPrefix = paddingX === 0 ? ` ${glyph} ` : ` ${glyph}`;
      rowCache = {
        width: safeWidth,
        reserved,
        paddingX,
        bashMode,
        empty,
        tintCursor,
        textFg,
        noColor,
        colorMode,
        themeToken,
        liveThemeKey: liveRowKey,
        promptPrefix,
        promptRowRaw: undefined,
        promptRowPainted: "",
        contRows: new Map<string, string>(),
      };
      this.cachedRows = rowCache;
    }

    const extraAfterBottom = lines.length - (bottomBorderIndex + 1);
    const totalOut = bottomBorderIndex + 1 + (extraAfterBottom > 0 ? extraAfterBottom : 0);
    const out = new Array<string>(totalOut);
    out[0] = topDivider;
    const showPlaceholder = empty && !bashMode;
    const paintBashCell = tintCursor ? (cell: string) => getPaint().fg("bashMode", cell) : undefined;

    for (let i = 1; i < bottomBorderIndex; i++) {
      const rawRow = lines[i] ?? "";
      if (i === 1 && reserved > 0) {
        if (rowCache.promptRowRaw === rawRow) {
          out[i] = rowCache.promptRowPainted;
        } else {
          let row = injectPromptAndPlaceholder(
            rawRow,
            safeWidth,
            reserved,
            rowCache.promptPrefix,
            showPlaceholder,
            paddingX,
            noColor,
            getPaint,
          );
          if (paintBashCell) row = tintFakeCursor(row, paintBashCell);
          if (textFg) row = paintForeground(row, textFg);
          rowCache.promptRowRaw = rawRow;
          rowCache.promptRowPainted = row;
          out[i] = row;
        }
      } else {
        let painted = rowCache.contRows.get(rawRow);
        if (painted === undefined) {
          let row = fitTextNoColor(`${continuationPrefix}${rawRow}`, safeWidth, noColor, ELLIPSIS_OPT);
          if (paintBashCell) row = tintFakeCursor(row, paintBashCell);
          if (textFg) row = paintForeground(row, textFg);
          if (rowCache.contRows.size >= CONT_ROW_CACHE_LIMIT) rowCache.contRows.clear();
          rowCache.contRows.set(rawRow, row);
          painted = row;
        }
        out[i] = painted;
      }
    }

    out[bottomBorderIndex] = bottomDivider;

    // Autocomplete menu rows remain unshifted so ProfileEditor.handleMouse aligns cleanly.
    if (extraAfterBottom > 0) {
      for (let i = bottomBorderIndex + 1; i < lines.length; i++) {
        out[i] = fitTextNoColor(lines[i] ?? "", safeWidth, noColor, PAD_OPT);
      }
    }

    if (!showingAutocomplete && themeToken !== undefined) {
      this.cachedFrame = {
        frame,
        width: safeWidth,
        reserved,
        paddingX,
        empty,
        bashMode,
        noContextBash,
        thinkingLevel,
        hasUsage,
        usageTokens,
        usageWindow,
        usagePercent,
        showsHardwareCursor,
        noColor,
        colorMode,
        themeToken,
        out,
      };
    } else {
      this.cachedFrame = undefined;
    }

    return out;
  }
}
