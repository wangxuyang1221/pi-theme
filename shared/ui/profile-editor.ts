import { CustomEditor, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  setKeybindings,
  stripTerminalSequences,
  type EditorTheme,
  type TUI,
} from "@earendil-works/pi-tui";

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

export interface ProfileEditorOptions {
  paddingX?: number;
  getThinkingLevel?: () => string;
}

export abstract class ProfileEditor extends CustomEditor {
  private capturingBorders = false;
  private capturedHiddenAbove = 0;
  private capturedHiddenBelow = 0;
  private bashDraft = false;
  private readonly readThinkingLevel: (() => string) | undefined;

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
  }

  protected getThinkingLevel(): string {
    return this.readThinkingLevel?.() ?? "off";
  }

  protected showsHardwareCursor(): boolean {
    return this.tui.getShowHardwareCursor?.() ?? false;
  }

  private syncBashDraft(notify: boolean): boolean {
    const next = this.getText().trimStart().startsWith("!");
    const changed = next !== this.bashDraft;
    this.bashDraft = next;
    if (notify && changed) this.onBashModeChange?.(next);
    return next;
  }

  isBashDraft(): boolean {
    return this.bashDraft;
  }

  override setText(text: string): void {
    super.setText(text);
    this.syncBashDraft(true);
  }

  override insertTextAtCursor(text: string): void {
    super.insertTextAtCursor(text);
    this.syncBashDraft(true);
  }

  protected isEmptyDraft(): boolean {
    const nativeIsEmpty = (this as unknown as { isEditorEmpty?: () => boolean }).isEditorEmpty;
    return typeof nativeIsEmpty === "function" ? nativeIsEmpty.call(this) : this.getText() === "";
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

  handleInput(data: string): void {
    const previousKeys = getKeybindings();
    setKeybindings(this.hostKeybindings);
    const submit = this.onSubmit;
    this.onSubmit = text => {
      if (text === "/copy" && this.onCopy) this.onCopy();
      else submit?.(text);
    };
    try {
      super.handleInput(data);
    } finally {
      this.onSubmit = submit;
      setKeybindings(previousKeys);
      this.syncBashDraft(true);
    }
  }

  protected sourceFrame(width: number): {
    lines: readonly string[];
    bottomBorderIndex: number;
    menuHeight: number;
    hiddenAbove: number;
    hiddenBelow: number;
  } {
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
    return {
      lines,
      bottomBorderIndex,
      menuHeight,
      hiddenAbove: this.capturedHiddenAbove,
      hiddenBelow: this.capturedHiddenBelow,
    };
  }

}
