import { CustomEditor, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, setKeybindings, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import {
  paintEditorFrameMentions,
  resolveMentionPaintSequences,
  type InlineSkillsHandle,
  type VisualLineSlice,
} from "../../../shared/ui/skill-mentions.js";

const BOTTOM_BORDER_SENTINEL = "\x1b_pi:editor-bottom-border\x07";

/**
 * Lightweight fallback editor mounted ONLY on stock Pi when no theme or third-party editor
 * occupies the single `setEditorComponent` slot.
 */
export class StockInlineSkillsEditor extends CustomEditor {
  private capturingBorders = false;
  private capturedHiddenAbove = 0;
  private capturedHiddenBelow = 0;

  constructor(
    tui: TUI,
    editorTheme: EditorTheme,
    private readonly hostKeybindings: KeybindingsManager,
    private readonly getTheme: () => Theme,
    private readonly handle: InlineSkillsHandle,
  ) {
    super(tui, editorTheme, hostKeybindings, { embedWorkingStatus: true });
  }

  private getGuardedState(): {
    lines: string[];
    cursorLine: number;
    cursorCol: number;
    lastWidth: number;
    paddingX: number;
    tryTriggerAutocomplete?: () => void;
    buildVisualLineMap?: (width: number) => VisualLineSlice[];
  } {
    const raw = this as unknown as {
      state?: { lines: string[]; cursorLine: number; cursorCol: number };
      lastWidth?: number;
      getPaddingX?: () => number;
      tryTriggerAutocomplete?: () => void;
      buildVisualLineMap?: (width: number) => VisualLineSlice[];
    };
    const cursor = this.getCursor();
    return {
      lines: raw.state?.lines ?? this.getLines(),
      cursorLine: raw.state?.cursorLine ?? cursor.line,
      cursorCol: raw.state?.cursorCol ?? cursor.col,
      lastWidth: typeof raw.lastWidth === "number" ? raw.lastWidth : 80,
      paddingX: typeof raw.getPaddingX === "function" ? raw.getPaddingX() : 0,
      tryTriggerAutocomplete: typeof raw.tryTriggerAutocomplete === "function" ? () => raw.tryTriggerAutocomplete!.call(this) : undefined,
      buildVisualLineMap: typeof raw.buildVisualLineMap === "function" ? (w) => raw.buildVisualLineMap!.call(this, w) : undefined,
    };
  }

  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    if (this.capturingBorders) this.capturedHiddenAbove = hiddenLineCount;
    return super.renderTopBorder(width, hiddenLineCount);
  }

  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    if (this.capturingBorders) {
      this.capturedHiddenBelow = hiddenLineCount;
      return BOTTOM_BORDER_SENTINEL;
    }
    return super.renderBottomBorder(width, hiddenLineCount);
  }

  override handleInput(data: string): void {
    const prevKeys = getKeybindings();
    setKeybindings(this.hostKeybindings);
    const wasOpen = this.isShowingAutocomplete();
    const isEsc = getKeybindings().matches(data, "tui.select.cancel");
    try {
      if (wasOpen && isEsc) {
        const state = this.getGuardedState();
        this.handle.notifyAutocompleteEscape(state.lines, state.cursorLine, state.cursorCol);
      }
      super.handleInput(data);
      if (!isEsc && !this.isShowingAutocomplete()) {
        const state = this.getGuardedState();
        if (this.handle.isCjkTriggerContext(state.lines, state.cursorLine, state.cursorCol)) {
          state.tryTriggerAutocomplete?.();
        }
      }
    } finally {
      setKeybindings(prevKeys);
    }
  }

  override render(width: number): string[] {
    this.capturingBorders = true;
    this.capturedHiddenAbove = 0;
    this.capturedHiddenBelow = 0;
    let lines: string[];
    try {
      lines = super.render(width);
    } finally {
      this.capturingBorders = false;
    }
    const bottomIdx = lines.lastIndexOf(BOTTOM_BORDER_SENTINEL);
    if (bottomIdx === -1) return lines;
    lines[bottomIdx] = super.renderBottomBorder(width, this.capturedHiddenBelow);

    const style = this.handle.getStyle();
    const paintSeq = resolveMentionPaintSequences(this.getTheme(), style);
    if (!paintSeq || bottomIdx <= 1) return lines;

    const state = this.getGuardedState();
    const mentions = this.handle.findMentions(state.lines.join("\n"));
    if (mentions.length === 0) return lines;

    const maxPad = Math.max(0, Math.floor((width - 1) / 2));
    const effectivePad = Math.min(state.paddingX, maxPad);
    const visualLines = state.buildVisualLineMap?.(state.lastWidth);
    return paintEditorFrameMentions({
      lines,
      bottomBorderIndex: bottomIdx,
      hiddenAbove: this.capturedHiddenAbove,
      paddingX: effectivePad,
      logicalLines: state.lines,
      visualLines,
      mentions,
      paintSeq,
    });
  }
}
