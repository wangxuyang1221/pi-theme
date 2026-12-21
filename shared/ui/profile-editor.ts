import { CustomEditor, type ContextUsage, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  setKeybindings,
  stripTerminalSequences,
  type AutocompleteItem,
  type EditorTheme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { sameKeys } from "./render-cache.js";
import type { ComposerLayout } from "./ui-options.js";
import {
  paintEditorFrameMentions,
  resolveMentionPaintSpec,
  type ActiveTriggerSpan,
  type InlineSkillsHandle,
  type InlineSkillsSkin,
  type VisualLineSlice,
} from "./skill-mentions.js";

export interface GuardedAutocompleteView {
  readonly prefix: string;
  readonly items: readonly AutocompleteItem[];
  readonly selectedIndex: number;
  readonly maxVisible: number;
  readonly startIndex: number;
  readonly endIndex: number;
}

const BOTTOM_BORDER_SENTINEL = "\x1b_pi:editor-bottom-border\x07";
const FAKE_CURSOR_START = "\x1b_pi:fc\x07";
const FAKE_CURSOR_END = "\x1b_pi:/fc\x07";
const FAKE_CURSOR_RE = /\x1b_pi:fc\x07([\s\S]*?)\x1b_pi:\/fc\x07/g;

/** Tint Pi's software reverse-video cursor cell while keeping adjacent CURSOR_MARKER intact. */
export function tintFakeCursor(line: string, paint: (text: string) => string): string {
  if (!line.includes(FAKE_CURSOR_START)) return line;
  return line.replace(
    FAKE_CURSOR_RE,
    (_match, inner: string) => `${FAKE_CURSOR_START}${paint(stripTerminalSequences(inner))}${FAKE_CURSOR_END}`,
  );
}

/**
 * Equivalent to `lines.join("\n").trimStart().startsWith("!")` without building the joined draft.
 * `\S` excludes exactly the WhiteSpace/LineTerminator set that `trimStart` removes.
 */
export function draftLinesStartWithBang(lines: readonly string[]): boolean {
  for (const line of lines) {
    const first = line.search(/\S/);
    if (first !== -1) return line.charCodeAt(first) === 0x21;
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
  private hostFrame?: { inputs: unknown[]; lines: readonly string[] };
  private capturingBorders = false;
  private capturedHiddenAbove = 0;
  private capturedHiddenBelow = 0;
  private lastLeftReserveCols = 0;
  protected lastBottomBorderIndex = 0;
  private bashDraft = false;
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

  override invalidate(): void {
    this.hostFrame = undefined;
    super.invalidate();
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

  /** Geometry of the last rendered text rows; undefined when the skin does not publish it. */
  protected composerLayout: ComposerLayout | undefined;

  getComposerLayout(): ComposerLayout | undefined {
    return this.composerLayout;
  }

  override setText(text: string): void {
    this.hostFrame = undefined;
    super.setText(text);
    this.syncBashDraft(true);
  }

  override insertTextAtCursor(text: string): void {
    this.hostFrame = undefined;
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
      // Every theme supplies its own top border after layout.
      return "";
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
    this.hostFrame = undefined;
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

  /**
   * Pi 1.9 lays out every logical line, including the offscreen part of the draft.
   * Reuse just the host rows, before mention and theme painting. The three skins
   * replace both borders. Live menus and paste markers have their own state.
   */
  private hostLines(width: number): readonly string[] {
    const host = this as unknown as {
      state?: { lines: string[]; cursorLine: number; cursorCol: number };
      scrollOffset?: number;
      pastes?: Map<number, string>;
    };
    const { state, scrollOffset, pastes } = host;
    const inputs = state && typeof scrollOffset === "number" && pastes instanceof Map
      && !pastes.size && !this.isShowingAutocomplete()
      ? [width, this.tui.terminal.rows, this.getEditorPaddingX(1), this.focused,
        state.cursorLine, state.cursorCol, ...state.lines]
      : undefined;
    // Rendering adjusts scrollOffset. The resulting offset is reported to renderTopBorder.
    if (inputs && this.hostFrame && scrollOffset === this.capturedHiddenAbove && sameKeys(this.hostFrame.inputs, inputs)) {
      return this.hostFrame.lines;
    }

    this.hostFrame = undefined;
    this.capturingBorders = true;
    this.capturedHiddenAbove = 0;
    this.capturedHiddenBelow = 0;
    try {
      const lines = super.render(width);
      if (inputs) this.hostFrame = { inputs, lines };
      return lines;
    } finally {
      this.capturingBorders = false;
    }
  }

  protected getGuardedAutocompleteView(): GuardedAutocompleteView | undefined {
    if (!this.isShowingAutocomplete()) return undefined;
    const raw = this as unknown as {
      autocompletePrefix?: unknown;
      autocompleteList?: {
        filteredItems?: unknown;
        selectedIndex?: unknown;
        maxVisible?: unknown;
        getVisibleRange?: () => { startIndex: number; endIndex: number };
      };
    };
    const list = raw.autocompleteList;
    if (!list || !Array.isArray(list.filteredItems) || list.filteredItems.length === 0) {
      return undefined;
    }
    const items = list.filteredItems as readonly AutocompleteItem[];
    const selectedIndex = typeof list.selectedIndex === "number" ? list.selectedIndex : 0;
    const maxVisible = typeof list.maxVisible === "number" && list.maxVisible > 0 ? list.maxVisible : 5;
    let startIndex: number;
    let endIndex: number;
    if (typeof list.getVisibleRange === "function") {
      const range = list.getVisibleRange();
      startIndex = range.startIndex;
      endIndex = range.endIndex;
    } else {
      startIndex = Math.max(0, Math.min(selectedIndex - Math.floor(maxVisible / 2), items.length - maxVisible));
      endIndex = Math.min(startIndex + maxVisible, items.length);
    }
    return {
      prefix: typeof raw.autocompletePrefix === "string" ? raw.autocompletePrefix : "",
      items,
      selectedIndex,
      maxVisible,
      startIndex,
      endIndex,
    };
  }

  protected sourceFrame(width: number): {
    lines: readonly string[];
    bottomBorderIndex: number;
    menuHeight: number;
    hiddenAbove: number;
    hiddenBelow: number;
  } {
    let lines = this.hostLines(width);
    const markerIndex = lines.lastIndexOf(BOTTOM_BORDER_SENTINEL);
    const bottomBorderIndex = markerIndex >= 0 ? markerIndex : lines.length - 1;
    const menuHeight = Math.max(0, lines.length - 1 - bottomBorderIndex);

    const handle = this.getInlineSkillsHandle?.();
    if (handle && bottomBorderIndex > 1) {
      const style = handle.getStyle();
      const theme = this.getTheme();
      const mentionPaint = resolveMentionPaintSpec(theme, style, this.inlineSkillsSkin);
      const customMentionSpans = this.inlineSkillsSkin?.resolveMentionSpans;
      const activeTriggerPaint = this.inlineSkillsSkin?.resolveActiveTriggerPaint?.(theme, style);
      if (mentionPaint || customMentionSpans || activeTriggerPaint) {
        const state = this.getGuardedEditorState();
        const mentions = (mentionPaint || customMentionSpans) ? handle.findMentions(state.lines.join("\n")) : [];
        let activeTrigger: ActiveTriggerSpan | undefined;
        if (activeTriggerPaint && this.isShowingAutocomplete()) {
          const ac = this.getGuardedAutocompleteView();
          if (ac && (ac.prefix.startsWith("$") || ac.prefix.startsWith("＄") || ac.prefix.startsWith("￥"))) {
            let lineBase = 0;
            for (let i = 0; i < state.cursorLine && i < state.lines.length; i++) {
              lineBase += state.lines[i]!.length + 1;
            }
            const end = lineBase + state.cursorCol;
            const start = Math.max(lineBase, end - ac.prefix.length);
            if (end > start) {
              activeTrigger = { start, sigilEnd: Math.min(end, start + 1), end };
            }
          }
        }
        if (mentions.length > 0 || activeTrigger) {
          const maxPadding = Math.max(0, Math.floor((width - 1) / 2));
          const effectivePaddingX = Math.min(this.getEditorPaddingX(1), maxPadding);
          const visualLines = state.buildVisualLineMap?.(state.lastWidth);
          lines = paintEditorFrameMentions({
            lines,
            bottomBorderIndex,
            hiddenAbove: this.capturedHiddenAbove,
            paddingX: effectivePaddingX,
            logicalLines: state.lines,
            visualLines,
            mentions,
            paintSeq: undefined,
            mentionPaint,
            resolveMentionSubSpans: customMentionSpans
              ? (m, rawText) => customMentionSpans({
                  theme,
                  style,
                  rawText,
                  name: m.name,
                  manualOnly: m.manualOnly,
                })
              : undefined,
            activeTrigger,
            activeTriggerPaint,
          });
        }
      }
    }

    return {
      lines,
      bottomBorderIndex,
      menuHeight,
      hiddenAbove: this.capturedHiddenAbove,
      hiddenBelow: this.capturedHiddenBelow,
    };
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
