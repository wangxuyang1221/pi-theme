import { visibleWidth, type Component, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { ProfileEditor, type ProfileEditorOptions, tintFakeCursor } from "../../../shared/ui/profile-editor.js";
import type { HeaderOptions } from "../../../shared/ui/ui-options.js";
import {
  fitToWidth,
  formatHomePath,
  normalizeWidth,
  paintBackground,
  paintForeground,
} from "../../../shared/ui/layout.js";
import { composerSurfaceBgAnsi, isNoColor, paintMaxEffortFg, paintMaxEffortPrompt } from "./codex-palette.js";

export { CodexFooter } from "./footer.js";

const DIRECTORY_INDENT = 5;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Codex CLI v0.172.0 borderless 2-line session header (history_cell/session.rs:44-50, 381-405).
 * Emits exactly 2 lines because Pi's interactive-mode wraps headerContainer with top & bottom Spacer(1).
 */
export class CodexHeader implements Component {
  private cached: {
    width: number;
    theme: Theme;
    lines: string[];
  } | undefined;

  constructor(private readonly options: HeaderOptions) {}

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];

    const theme = this.options.getTheme();
    const cached = this.cached;
    if (cached && cached.width === safeWidth && cached.theme === theme) {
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
    this.cached = { width: safeWidth, theme, lines };
    return lines;
  }

  invalidate(): void {
    this.cached = undefined;
  }
}

const PLACEHOLDER = "Ask Pi to do anything";

export class CodexEditor extends ProfileEditor {
  private paintedCache: {
    width: number;
    foreground: string;
    background: string;
    lines: Map<string, string>;
  } | undefined;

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
    super.invalidate();
  }

  private paintFrame(lines: readonly string[], width: number, theme: Theme): string[] {
    const background = composerSurfaceBgAnsi(theme);
    const foreground = theme.getFgAnsi("text");
    const previous = this.paintedCache;
    const reusable = previous
      && previous.width === width
      && previous.foreground === foreground
      && previous.background === background
      ? previous.lines
      : undefined;
    const next = new Map<string, string>();
    const painted = lines.map((line) => {
      let result = reusable?.get(line) ?? next.get(line);
      if (result === undefined) {
        const fgLine = paintForeground(line, foreground);
        result = background ? paintBackground(fgLine, width, background) : fitToWidth(fgLine, width, { pad: true });
      }
      next.set(line, result);
      return result;
    });
    this.paintedCache = { width, foreground, background, lines: next };
    return painted;
  }

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];

    const theme = this.getTheme();
    const empty = this.isEmptyDraft();
    const bashMode = this.isBashDraft();
    const thinkingLevel = this.getThinkingLevel();
    const { lines, bottomBorderIndex, hiddenAbove, hiddenBelow } = this.sourceFrame(safeWidth);

    const band = lines.slice(0, bottomBorderIndex + 1);
    const menu = lines.slice(bottomBorderIndex + 1);

    const isMaxEffort = thinkingLevel === "max";
    // Top & bottom shaded breathing rows; subtle right-aligned ↑ / ↓ when draft scrolls.
    band[0] = scrollEdgeRow(safeWidth, theme, hiddenAbove > 0 ? "↑" : "");
    band[bottomBorderIndex] = scrollEdgeRow(safeWidth, theme, hiddenBelow > 0 ? "↓" : "");
    if (band.length > 1) {
      band[1] = addPrompt(band[1]!, theme, {
        showPlaceholder: empty && !bashMode,
        bashMode,
        isMaxEffort,
        width: safeWidth,
      });
    }
    if (isMaxEffort && !bashMode && !this.showsHardwareCursor() && !isNoColor()) {
      for (let index = 1; index < bottomBorderIndex; index += 1) {
        band[index] = tintFakeCursor(band[index]!, (cell) => paintMaxEffortFg(theme, cell));
      }
    }

    const paintedBand = this.paintFrame(band, safeWidth, theme);
    return menu.length > 0 ? [...paintedBand, ...menu] : paintedBand;
  }
}

function scrollEdgeRow(width: number, theme: Theme, arrow: string): string {
  if (!arrow || width < 4) return " ".repeat(width);
  return `${" ".repeat(width - 2)}${theme.fg("dim", arrow)} `;
}

function middleEllipsis(path: string, width: number): string {
  if (visibleWidth(path) <= width) return path;
  if (width <= 1) return width === 1 ? "…" : "";
  if (width < 8) return `…${keepEnd(path, width - 1)}`;
  const parts = path.split("/");
  let tail = parts.pop() ?? "";
  const head = parts.shift() ?? "";
  while (parts.length && visibleWidth(`${head}/…/${parts.at(-1)}/${tail}`) <= width) {
    tail = `${parts.pop()}/${tail}`;
  }
  const joined = head ? `${head}/…/${tail}` : `…/${tail}`;
  return visibleWidth(joined) <= width ? joined : `…${keepEnd(tail, width - 1)}`;
}

function keepEnd(text: string, width: number): string {
  const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(text), part => part.segment);
  const kept: string[] = [];
  let used = 0;
  for (let index = graphemes.length - 1; index >= 0; index--) {
    const segment = graphemes[index]!;
    const segmentWidth = visibleWidth(segment);
    if (used + segmentWidth > width) break;
    kept.push(segment);
    used += segmentWidth;
  }
  return kept.reverse().join("");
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
  const gap = " ".repeat(Math.max(0, 2 - visibleWidth(prefix)));
  return fitToWidth(`${prefix}${gap}${theme.fg("dim", PLACEHOLDER)}`, options.width, { ellipsis: "…" });
}
