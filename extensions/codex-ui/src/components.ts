import { visibleWidth, type Component, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { ProfileEditor, type ProfileEditorOptions, tintFakeCursor } from "../../../shared/ui/profile-editor.js";
import type { HeaderOptions } from "../../../shared/ui/ui-options.js";
import {
  fastVisibleWidth,
  fitToWidth,
  formatHomePath,
  middleEllipsis,
  normalizeWidth,
  paintBackground,
  paintForeground,
} from "../../../shared/ui/layout.js";
import { canMemoizeTheme } from "../../../shared/ui/theme-fingerprint.js";
import { colorModeOf, composerSurfaceBgAnsi, isNoColor, paintMaxEffortFg, paintMaxEffortPrompt } from "./codex-palette.js";

export { CodexFooter } from "./footer.js";

const DIRECTORY_INDENT = 5;
const MAX_PAINTED_LINES = 256;

function measureWidth(text: string): number {
  const fast = fastVisibleWidth(text);
  return fast >= 0 ? fast : visibleWidth(text);
}

/**
 * Codex CLI v0.172.0 borderless 2-line session header (history_cell/session.rs:44-50, 381-405).
 * Emits exactly 2 lines because Pi's interactive-mode wraps headerContainer with top & bottom Spacer(1).
 */
export class CodexHeader implements Component {
  private cached: {
    width: number;
    theme: Theme;
    noColor: boolean;
    lines: string[];
  } | undefined;

  constructor(private readonly options: HeaderOptions) {}

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];

    const theme = this.options.getTheme();
    const noColor = isNoColor();
    const cached = this.cached;
    if (cached && cached.width === safeWidth && cached.theme === theme && cached.noColor === noColor) {
      return cached.lines;
    }

    const title = `  ${theme.fg("accent", ">_ ")}${theme.bold(theme.fg("text", "pi"))}${theme.fg("dim", ` (v${this.options.version})`)}`;
    const directory = formatHomePath(this.options.cwd, this.options.home);
    const pathRoom = Math.max(0, safeWidth - DIRECTORY_INDENT);
    const truncatedDir = pathRoom > 0 ? middleEllipsis(directory, pathRoom) : "";
    const dirLine = truncatedDir ? `${" ".repeat(DIRECTORY_INDENT)}${theme.fg("dim", truncatedDir)}` : "";

    const lines = [
      fitToWidth(title, safeWidth, { ellipsis: "…" }),
      fitToWidth(dirLine, safeWidth, { ellipsis: "…" }),
    ];
    this.cached = { width: safeWidth, theme, noColor, lines };
    return lines;
  }

  invalidate(): void {
    this.cached = undefined;
  }
}

const PLACEHOLDER = "Ask Pi to do anything";

interface CachedEditorFrame {
  frame: object;
  width: number;
  empty: boolean;
  bashMode: boolean;
  thinkingLevel: string;
  showsHardwareCursor: boolean;
  noColor: boolean;
  colorMode: "truecolor" | "256color";
  appearance: unknown;
  theme: Theme;
  themeColors: unknown;
  themeKey: string | undefined;
  lines: string[];
}

function editorThemeKey(
  theme: Theme,
  colorMode: "truecolor" | "256color",
  noColor: boolean,
  bashMode: boolean,
  isMaxEffort: boolean,
): string {
  const prompt = bashMode
    ? theme.bold(theme.fg("bashMode", "›"))
    : isMaxEffort
      ? paintMaxEffortPrompt(theme, "›")
      : theme.bold(theme.fg("text", "›"));
  const maxFg = isMaxEffort && !bashMode && !noColor ? paintMaxEffortFg(theme, "x") : "";
  return `${colorMode}\0${theme.appearance ?? ""}\0${composerSurfaceBgAnsi(theme)}\0${theme.getFgAnsi("text")}\0${theme.fg("dim", "x")}\0${prompt}\0${maxFg}`;
}

export class CodexEditor extends ProfileEditor {
  private paintedCache: {
    width: number;
    foreground: string;
    background: string;
    lines: Map<string, string>;
  } | undefined;
  private renderedCache: CachedEditorFrame | undefined;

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
      paddingX: 2,
    });
  }

  override setPaddingX(paddingX: number): void {
    // Codex CLI LIVE_PREFIX_COLS = 2 reserves col 0 for `›` and col 1 for its trailing space.
    super.setPaddingX(Math.max(2, paddingX));
  }

  override invalidate(): void {
    this.paintedCache = undefined;
    this.renderedCache = undefined;
    super.invalidate();
  }

  private paintFrame(lines: readonly string[], width: number, theme: Theme): string[] {
    const background = composerSurfaceBgAnsi(theme);
    const foreground = theme.getFgAnsi("text");
    let cache = this.paintedCache;
    if (
      cache === undefined
      || cache.width !== width
      || cache.foreground !== foreground
      || cache.background !== background
    ) {
      if (cache !== undefined) {
        cache.width = width;
        cache.foreground = foreground;
        cache.background = background;
        cache.lines.clear();
      } else {
        cache = { width, foreground, background, lines: new Map<string, string>() };
        this.paintedCache = cache;
      }
    } else if (cache.lines.size >= MAX_PAINTED_LINES) {
      cache.lines.clear();
    }

    const store = cache.lines;
    const len = lines.length;
    const painted = new Array<string>(len);
    for (let i = 0; i < len; i++) {
      const line = lines[i]!;
      let result = store.get(line);
      if (result === undefined) {
        const fgLine = paintForeground(line, foreground);
        result = background ? paintBackground(fgLine, width, background) : fitToWidth(fgLine, width, { pad: true });
        store.set(line, result);
      }
      painted[i] = result;
    }
    return painted;
  }

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];

    const theme = this.getTheme();
    const empty = this.isEmptyDraft();
    const bashMode = this.isBashDraft();
    const thinkingLevel = this.getThinkingLevel();
    const showsHardwareCursor = this.showsHardwareCursor();
    const noColor = isNoColor();
    const colorMode = colorModeOf(theme);
    const showingAutocomplete = this.isShowingAutocomplete();
    const frame = this.sourceFrame(safeWidth);
    const isMaxEffort = thinkingLevel === "max";

    if (!showingAutocomplete && frame.menuHeight === 0) {
      const memoizable = canMemoizeTheme(theme);
      const themeColors = memoizable ? theme.colors : undefined;
      const appearance = theme.appearance;
      const themeKey = memoizable ? undefined : editorThemeKey(theme, colorMode, noColor, bashMode, isMaxEffort);
      const cached = this.renderedCache;
      if (
        cached !== undefined
        && cached.frame === frame
        && cached.width === safeWidth
        && cached.empty === empty
        && cached.bashMode === bashMode
        && cached.thinkingLevel === thinkingLevel
        && cached.showsHardwareCursor === showsHardwareCursor
        && cached.noColor === noColor
        && cached.colorMode === colorMode
        && (memoizable
          ? cached.themeKey === undefined && cached.theme === theme && cached.themeColors === themeColors && cached.appearance === appearance
          : cached.themeKey === themeKey)
      ) {
        return cached.lines;
      }

      const paintedBand = this.renderBand(frame, safeWidth, theme, empty, bashMode, isMaxEffort, showsHardwareCursor, noColor);
      this.renderedCache = {
        frame,
        width: safeWidth,
        empty,
        bashMode,
        thinkingLevel,
        showsHardwareCursor,
        noColor,
        colorMode,
        appearance,
        theme,
        themeColors,
        themeKey,
        lines: paintedBand,
      };
      return paintedBand;
    }

    this.renderedCache = undefined;
    const paintedBand = this.renderBand(frame, safeWidth, theme, empty, bashMode, isMaxEffort, showsHardwareCursor, noColor);
    if (frame.menuHeight === 0) return paintedBand;
    const menuStart = frame.bottomBorderIndex + 1;
    const out = new Array<string>(paintedBand.length + (frame.lines.length - menuStart));
    for (let i = 0; i < paintedBand.length; i++) out[i] = paintedBand[i]!;
    for (let i = menuStart; i < frame.lines.length; i++) out[paintedBand.length + i - menuStart] = frame.lines[i]!;
    return out;
  }

  private renderBand(
    frame: {
      lines: readonly string[];
      bottomBorderIndex: number;
      hiddenAbove: number;
      hiddenBelow: number;
    },
    safeWidth: number,
    theme: Theme,
    empty: boolean,
    bashMode: boolean,
    isMaxEffort: boolean,
    showsHardwareCursor: boolean,
    noColor: boolean,
  ): string[] {
    const { lines, bottomBorderIndex, hiddenAbove, hiddenBelow } = frame;
    const bandLen = bottomBorderIndex + 1;
    const band = new Array<string>(bandLen);
    // Top & bottom shaded breathing rows; subtle right-aligned ↑ / ↓ when draft scrolls.
    band[0] = scrollEdgeRow(safeWidth, theme, hiddenAbove > 0 ? "↑" : "");
    for (let i = 1; i < bottomBorderIndex; i++) {
      band[i] = lines[i]!;
    }
    band[bottomBorderIndex] = scrollEdgeRow(safeWidth, theme, hiddenBelow > 0 ? "↓" : "");
    if (bandLen > 1) {
      band[1] = addPrompt(band[1]!, theme, {
        showPlaceholder: empty && !bashMode,
        bashMode,
        isMaxEffort,
        width: safeWidth,
      });
    }
    if (isMaxEffort && !bashMode && !showsHardwareCursor && !noColor) {
      for (let index = 1; index < bottomBorderIndex; index += 1) {
        band[index] = tintFakeCursor(band[index]!, (cell) => paintMaxEffortFg(theme, cell));
      }
    }
    return this.paintFrame(band, safeWidth, theme);
  }
}

function scrollEdgeRow(width: number, theme: Theme, arrow: string): string {
  if (!arrow || width < 4) return " ".repeat(width);
  return `${" ".repeat(width - 2)}${theme.fg("dim", arrow)} `;
}

function addPrompt(
  line: string,
  theme: Theme,
  options: { showPlaceholder: boolean; bashMode: boolean; isMaxEffort: boolean; width: number },
): string {
  const prompt = options.bashMode
    ? theme.bold(theme.fg("bashMode", "›"))
    : options.isMaxEffort
      ? paintMaxEffortPrompt(theme, "›")
      : theme.bold(theme.fg("text", "›"));

  // paddingX=2 puts 2 leading spaces before text/cursor at col 2.
  let prompted: string;
  if (line.startsWith("  ")) {
    prompted = `${prompt} ${line.slice(2)}`;
  } else if (line.startsWith(" ")) {
    prompted = `${prompt}${line.slice(1)}`;
  } else {
    prompted = `${prompt}${line}`;
  }

  if (!options.showPlaceholder) return prompted;

  // Preserve Pi's hardware and fake cursor markers at col 2 while rendering dim placeholder
  // directly starting at col 2 (no extra space before 'A').
  const prefix = prompted.trimEnd();
  const fakeCursorBlank = "\x1b_pi:fc\x07 \x1b_pi:/fc\x07";
  if (prefix.includes(fakeCursorBlank)) {
    const withFirst = prefix.replace(fakeCursorBlank, `\x1b_pi:fc\x07${theme.fg("dim", PLACEHOLDER[0]!)}\x1b_pi:/fc\x07`);
    return fitToWidth(`${withFirst}${theme.fg("dim", PLACEHOLDER.slice(1))}`, options.width, { ellipsis: "…" });
  }
  const gap = " ".repeat(Math.max(0, 2 - measureWidth(prefix)));
  return fitToWidth(`${prefix}${gap}${theme.fg("dim", PLACEHOLDER)}`, options.width, { ellipsis: "…" });
}
