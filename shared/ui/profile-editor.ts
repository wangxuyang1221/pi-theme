import { CustomEditor, type ContextUsage, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  setKeybindings,
  type EditorTheme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { stripTerminalSequencesFast } from "./layout.js";
import {
  paintEditorFrameMentions,
  resolveMentionPaintSequences,
  type InlineSkillsHandle,
  type InlineSkillsPaintMode,
  type InlineSkillsSkin,
  type MentionSpan,
  type VisualLineSlice,
} from "./skill-mentions.js";
import { getThemeMemoToken } from "./theme-fingerprint.js";
import { isNoColor } from "./tool-preview-lines.js";

const BOTTOM_BORDER_SENTINEL = "\x1b_pi:editor-bottom-border\x07";
const FAKE_CURSOR_START = "\x1b_pi:fc\x07";
const FAKE_CURSOR_END = "\x1b_pi:/fc\x07";
const FAKE_CURSOR_RE = /\x1b_pi:fc\x07([\s\S]*?)\x1b_pi:\/fc\x07/g;

function shallowLinesEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface SourceFrameResult {
  lines: readonly string[];
  bottomBorderIndex: number;
  menuHeight: number;
  hiddenAbove: number;
  hiddenBelow: number;
}

interface CachedSourceFrame {
  width: number;
  terminalRows: number;
  focused: boolean;
  showsHardwareCursor: boolean;
  paddingX: number;
  scrollOffset: number;
  cursorLine: number;
  cursorCol: number;
  borderColor: unknown;
  lines: string[];
  handle: InlineSkillsHandle | undefined;
  paintMode: InlineSkillsPaintMode | undefined;
  paintOpen: string | undefined;
  paintClose: string | undefined;
  themeToken: object | undefined;
  noColor: boolean;
  frame: SourceFrameResult;
}

interface CachedMentionAnalysis {
  handle: InlineSkillsHandle;
  lines: string[];
  mentions: readonly MentionSpan[];
  visualWidth: number;
  visualLines: VisualLineSlice[] | undefined;
}

/** Tint Pi's software reverse-video cursor cell while keeping adjacent CURSOR_MARKER intact. */
export function tintFakeCursor(line: string, paint: (text: string) => string): string {
  if (!line.includes(FAKE_CURSOR_START)) return line;
  return line.replace(
    FAKE_CURSOR_RE,
    (_match, inner: string) => `${FAKE_CURSOR_START}${paint(stripTerminalSequencesFast(inner))}${FAKE_CURSOR_END}`,
  );
}

/**
 * Equivalent to `lines.join("\n").trimStart().startsWith("!")` without building the joined draft.
 * `\S` excludes exactly the WhiteSpace/LineTerminator set that `trimStart` removes.
 */
export function draftLinesStartWithBang(lines: readonly string[]): boolean {
  for (let l = 0; l < lines.length; l++) {
    const line = lines[l]!;
    const len = line.length;
    let i = 0;
    while (i < len) {
      const c = line.charCodeAt(i);
      if (c === 0x20 || (c >= 0x09 && c <= 0x0d)) {
        i++;
        continue;
      }
      if (c < 0x80) return c === 0x21;
      const first = line.search(/\S/);
      if (first !== -1) return line.charCodeAt(first) === 0x21;
      break;
    }
  }
  return false;
}

export interface ProfileEditorOptions {
  paddingX?: number;
  getThinkingLevel?: () => string;
  /** Live context usage for composer chrome; undefined when the host has no estimate. */
  getContextUsage?: () => ContextUsage | undefined;
  getInlineSkillsHandle?: () => InlineSkillsHandle | undefined;
  inlineSkillsSkin?: InlineSkillsSkin;
}

export abstract class ProfileEditor extends CustomEditor {
  private capturingBorders = false;
  private capturedHiddenAbove = 0;
  private capturedHiddenBelow = 0;
  private lastLeftReserveCols = 0;
  private lastBottomBorderIndex = 0;
  private bashDraft = false;
  private cachedSourceFrame: CachedSourceFrame | undefined;
  private cachedMentionAnalysis: CachedMentionAnalysis | undefined;
  private cachedMentionPaint: {
    themeToken: object;
    noColor: boolean;
    paintMode: InlineSkillsPaintMode;
    seq: { open: string; close: string } | undefined;
  } | undefined;
  private readonly readThinkingLevel: (() => string) | undefined;
  private readonly readContextUsage: (() => ContextUsage | undefined) | undefined;
  private readonly getInlineSkillsHandle: (() => InlineSkillsHandle | undefined) | undefined;
  private readonly inlineSkillsSkin: InlineSkillsSkin | undefined;

  constructor(
    tui: TUI,
    editorTheme: EditorTheme,
    private readonly hostKeybindings: KeybindingsManager,
    protected readonly getTheme: () => Theme,
    private readonly onCopy?: () => void,
    private readonly onBashModeChange?: (bashMode: boolean) => void,
    editorOptions?: ProfileEditorOptions,
  ) {
    super(tui, editorTheme, hostKeybindings, { paddingX: editorOptions?.paddingX ?? 1 });
    this.readThinkingLevel = editorOptions?.getThinkingLevel;
    this.readContextUsage = editorOptions?.getContextUsage;
    this.getInlineSkillsHandle = editorOptions?.getInlineSkillsHandle;
    this.inlineSkillsSkin = editorOptions?.inlineSkillsSkin;
  }

  protected getThinkingLevel(): string {
    return this.readThinkingLevel?.() ?? "off";
  }

  protected getContextUsage(): ContextUsage | undefined {
    return this.readContextUsage?.();
  }

  protected showsHardwareCursor(): boolean {
    return this.tui.getShowHardwareCursor?.() ?? false;
  }

  private syncBashDraft(notify: boolean): boolean {
    const raw = this as unknown as { state?: { lines: readonly string[] } };
    const next = draftLinesStartWithBang(raw.state?.lines ?? this.getLines());
    const changed = next !== this.bashDraft;
    this.bashDraft = next;
    if (notify && changed) this.onBashModeChange?.(next);
    return next;
  }

  isBashDraft(): boolean {
    return this.bashDraft;
  }

  override invalidate(): void {
    this.cachedSourceFrame = undefined;
    this.cachedMentionAnalysis = undefined;
    this.cachedMentionPaint = undefined;
    super.invalidate();
  }

  override setText(text: string): void {
    this.cachedSourceFrame = undefined;
    super.setText(text);
    this.syncBashDraft(true);
  }

  override insertTextAtCursor(text: string): void {
    this.cachedSourceFrame = undefined;
    super.insertTextAtCursor(text);
    this.syncBashDraft(true);
  }

  protected isEmptyDraft(): boolean {
    const nativeIsEmpty = (this as unknown as { isEditorEmpty?: () => boolean }).isEditorEmpty;
    return typeof nativeIsEmpty === "function" ? nativeIsEmpty.call(this) : this.getText() === "";
  }

  protected getEditorPaddingX(fallback = 1): number {
    const nativeGetPaddingX = (this as unknown as { getPaddingX?: () => number }).getPaddingX;
    return typeof nativeGetPaddingX === "function" ? nativeGetPaddingX.call(this) : fallback;
  }

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const reserved = this.lastLeftReserveCols;
    if (reserved > 0) {
      const innerWidth = Math.max(1, event.width - reserved);
      if (event.y >= 1 && event.y < this.lastBottomBorderIndex) {
        return super.handleMouse({
          ...event,
          x: Math.max(0, event.x - reserved),
          width: innerWidth,
        });
      }
      if (event.y > this.lastBottomBorderIndex) {
        return super.handleMouse({ ...event, width: innerWidth });
      }
    }
    return super.handleMouse(event);
  }

  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    if (this.capturingBorders) {
      this.capturedHiddenAbove = hiddenLineCount;
    }
    return super.renderTopBorder(width, hiddenLineCount);
  }

  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    if (this.capturingBorders) {
      this.capturedHiddenBelow = hiddenLineCount;
      return BOTTOM_BORDER_SENTINEL;
    }
    return super.renderBottomBorder(width, hiddenLineCount);
  }

  private getGuardedEditorState(): {
    lines: string[];
    cursorLine: number;
    cursorCol: number;
    lastWidth: number;
    tryTriggerAutocomplete?: () => void;
    buildVisualLineMap?: (width: number) => VisualLineSlice[];
  } {
    const raw = this as unknown as {
      state?: { lines: string[]; cursorLine: number; cursorCol: number };
      lastWidth?: number;
      tryTriggerAutocomplete?: () => void;
      buildVisualLineMap?: (width: number) => VisualLineSlice[];
    };
    const cursor = this.getCursor();
    return {
      lines: raw.state?.lines ?? this.getLines(),
      cursorLine: raw.state?.cursorLine ?? cursor.line,
      cursorCol: raw.state?.cursorCol ?? cursor.col,
      lastWidth: typeof raw.lastWidth === "number" ? raw.lastWidth : 80,
      tryTriggerAutocomplete: typeof raw.tryTriggerAutocomplete === "function" ? () => raw.tryTriggerAutocomplete!.call(this) : undefined,
      buildVisualLineMap: typeof raw.buildVisualLineMap === "function" ? (w) => raw.buildVisualLineMap!.call(this, w) : undefined,
    };
  }

  handleInput(data: string): void {
    const previousKeys = getKeybindings();
    setKeybindings(this.hostKeybindings);
    const submit = this.onSubmit;
    this.onSubmit = text => {
      if (text === "/copy" && this.onCopy) this.onCopy();
      else submit?.(text);
    };
    const handle = this.getInlineSkillsHandle?.();
    const wasShowingAutocomplete = this.isShowingAutocomplete();
    const isEsc = getKeybindings().matches(data, "tui.select.cancel");
    try {
      if (handle && wasShowingAutocomplete && isEsc) {
        const state = this.getGuardedEditorState();
        handle.notifyAutocompleteEscape(state.lines, state.cursorLine, state.cursorCol);
      }
      super.handleInput(data);
      if (handle && !isEsc && !this.isShowingAutocomplete()) {
        const state = this.getGuardedEditorState();
        if (handle.isCjkTriggerContext(state.lines, state.cursorLine, state.cursorCol)) {
          state.tryTriggerAutocomplete?.();
        }
      }
    } finally {
      this.onSubmit = submit;
      setKeybindings(previousKeys);
      this.syncBashDraft(true);
    }
  }

  protected sourceFrame(width: number): SourceFrameResult {
    const raw = this as unknown as {
      state?: { lines: string[]; cursorLine: number; cursorCol: number };
      scrollOffset?: number;
      lastWidth?: number;
      borderColor?: unknown;
    };
    const showingAutocomplete = this.isShowingAutocomplete();
    const handle = this.getInlineSkillsHandle?.();
    const style = handle?.getStyle();
    const noColor = isNoColor();
    const theme = this.getTheme();
    const themeToken = getThemeMemoToken(theme);
    const paddingX = this.getEditorPaddingX(1);
    const terminalRows = this.tui.terminal.rows;
    const focused = this.focused;
    const showsHardwareCursor = this.showsHardwareCursor();
    const scrollOffset = typeof raw.scrollOffset === "number" ? raw.scrollOffset : 0;
    const currentLines = raw.state?.lines ?? this.getLines();
    const cursorLine = raw.state?.cursorLine ?? this.getCursor().line;
    const cursorCol = raw.state?.cursorCol ?? this.getCursor().col;
    const borderColor = raw.borderColor;

    // Fast-path unmodified real Theme instances (including Pi's global theme Proxy) on steady frames.
    const cached = this.cachedSourceFrame;
    if (
      !showingAutocomplete
      && cached !== undefined
      && themeToken !== undefined
      && cached.themeToken === themeToken
      && cached.width === width
      && cached.terminalRows === terminalRows
      && cached.focused === focused
      && cached.showsHardwareCursor === showsHardwareCursor
      && cached.paddingX === paddingX
      && cached.scrollOffset === scrollOffset
      && cached.cursorLine === cursorLine
      && cached.cursorCol === cursorCol
      && cached.borderColor === borderColor
      && cached.handle === handle
      && cached.paintMode === style?.paint
      && cached.noColor === noColor
      && shallowLinesEqual(cached.lines, currentLines)
    ) {
      return cached.frame;
    }

    this.capturingBorders = true;
    this.capturedHiddenAbove = 0;
    this.capturedHiddenBelow = 0;
    let lines: readonly string[];
    try {
      lines = super.render(width);
    } finally {
      this.capturingBorders = false;
    }
    const markerIndex = lines.lastIndexOf(BOTTOM_BORDER_SENTINEL);
    const bottomBorderIndex = markerIndex >= 0 ? markerIndex : lines.length - 1;
    const menuHeight = Math.max(0, lines.length - 1 - bottomBorderIndex);

    let resolvedPaintSeq: { open: string; close: string } | undefined;
    if (handle && style && bottomBorderIndex > 1) {
      if (
        themeToken !== undefined
        && this.cachedMentionPaint !== undefined
        && this.cachedMentionPaint.themeToken === themeToken
        && this.cachedMentionPaint.noColor === noColor
        && this.cachedMentionPaint.paintMode === style.paint
      ) {
        resolvedPaintSeq = this.cachedMentionPaint.seq;
      } else {
        resolvedPaintSeq = resolveMentionPaintSequences(theme, style, this.inlineSkillsSkin);
        if (themeToken !== undefined) {
          this.cachedMentionPaint = {
            themeToken,
            noColor,
            paintMode: style.paint,
            seq: resolvedPaintSeq,
          };
        }
      }
      if (resolvedPaintSeq) {
        const state = this.getGuardedEditorState();
        let analysis = this.cachedMentionAnalysis;
        if (!analysis || analysis.handle !== handle || !shallowLinesEqual(analysis.lines, state.lines)) {
          const mentions = handle.findMentions(state.lines.join("\n"));
          const visualLines = mentions.length > 0 ? state.buildVisualLineMap?.(state.lastWidth) : undefined;
          analysis = {
            handle,
            lines: [...state.lines],
            mentions,
            visualWidth: state.lastWidth,
            visualLines,
          };
          this.cachedMentionAnalysis = analysis;
        } else if (analysis.mentions.length > 0 && (analysis.visualWidth !== state.lastWidth || analysis.visualLines === undefined)) {
          analysis.visualWidth = state.lastWidth;
          analysis.visualLines = state.buildVisualLineMap?.(state.lastWidth);
        }
        if (analysis.mentions.length > 0) {
          const maxPadding = Math.max(0, Math.floor((width - 1) / 2));
          const effectivePaddingX = Math.min(paddingX, maxPadding);
          lines = paintEditorFrameMentions({
            lines,
            bottomBorderIndex,
            hiddenAbove: this.capturedHiddenAbove,
            paddingX: effectivePaddingX,
            logicalLines: state.lines,
            visualLines: analysis.visualLines,
            mentions: analysis.mentions,
            paintSeq: resolvedPaintSeq,
          });
        }
      }
    }

    const frame: SourceFrameResult = {
      lines,
      bottomBorderIndex,
      menuHeight,
      hiddenAbove: this.capturedHiddenAbove,
      hiddenBelow: this.capturedHiddenBelow,
    };

    if (!showingAutocomplete) {
      const postScrollOffset = typeof raw.scrollOffset === "number" ? raw.scrollOffset : scrollOffset;
      this.cachedSourceFrame = {
        width,
        terminalRows,
        focused,
        showsHardwareCursor,
        paddingX,
        scrollOffset: postScrollOffset,
        cursorLine,
        cursorCol,
        borderColor,
        lines: [...currentLines],
        handle,
        paintMode: style?.paint,
        paintOpen: resolvedPaintSeq?.open,
        paintClose: resolvedPaintSeq?.close,
        themeToken,
        noColor,
        frame,
      };
    } else {
      this.cachedSourceFrame = undefined;
    }

    return frame;
  }

  /** Render the base editor narrowed by `reservedLeftCols` and keep mouse hit-testing aligned to the same offset. */
  protected renderFrameWithLeftReserve(safeWidth: number, reservedLeftCols: number) {
    const reserved = Math.max(0, reservedLeftCols);
    const frame = this.sourceFrame(Math.max(1, safeWidth - reserved));
    this.lastLeftReserveCols = reserved;
    this.lastBottomBorderIndex = frame.bottomBorderIndex;
    return frame;
  }
}
