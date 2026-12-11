import { type Component } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { ProfileEditor } from "../../../shared/ui/profile-editor.js";
import type { HeaderOptions } from "../../../shared/ui/ui-options.js";
import { normalizeWidth } from "../../../shared/ui/layout.js";
import { bindingText } from "../../../shared/ui/keybinding-hints.js";
import { isNoColorEnv } from "../../../shared/ui/service-tier.js";
import {
  clearClaudeEditorLineCache,
  createClaudeEditorLineCache,
  renderClaudeEditorFrame,
  renderClaudeHeader,
  resolveDisplayUser,
} from "./claude-components.js";
import { createThemeKeyMemo } from "./claude-palette.js";
export { ClaudeFooter } from "./footer.js";

const headerThemeKey = createThemeKeyMemo("ch", (theme) => (
  `${theme.getColorMode()}\0${theme.bold("x")}\0${theme.fg("accent", "x")}\0${theme.fg("dim", "x")}\0${theme.fg("muted", "x")}\0${theme.fg("text", "x")}\0${theme.fg("borderMuted", "x")}`
));

const editorThemeKey = createThemeKeyMemo("ce", (theme) => (
  `${theme.getColorMode()}\0${theme.bold("x")}\0${theme.fg("border", "x")}\0${theme.fg("bashMode", "x")}\0${theme.fg("text", "x")}\0${theme.fg("dim", "x")}\0${theme.getFgAnsi("text")}\0${theme.getBgAnsi("selectedBg")}`
));

export class ClaudeHeader implements Component {
  private resolvedUserName: string | undefined;
  private hasResolvedUserName: boolean;
  private cached: {
    width: number;
    theme: Theme;
    themeKey: string;
    modelId: string;
    thinking: string;
    branch: string | null;
    expandKey: string;
    thinkingKey: string;
    lines: string[];
  } | undefined;

  constructor(private readonly options: HeaderOptions) {
    if (options.userName !== undefined) {
      this.resolvedUserName = options.userName;
      this.hasResolvedUserName = true;
    } else {
      this.hasResolvedUserName = false;
    }
  }

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];

    const theme = this.options.getTheme();
    const themeKey = headerThemeKey(theme);
    const modelId = this.options.getModelId() ?? "No model";
    const thinking = this.options.getThinkingLevel();
    const branch = this.options.getBranch?.() ?? null;
    const keybindings = this.options.getKeybindings?.();
    const expandKey = bindingText(keybindings, "app.tools.expand");
    const thinkingKey = bindingText(keybindings, "app.thinking.cycle");
    const cached = this.cached;
    if (
      cached
      && cached.width === safeWidth
      && cached.theme === theme
      && cached.themeKey === themeKey
      && cached.modelId === modelId
      && cached.thinking === thinking
      && cached.branch === branch
      && cached.expandKey === expandKey
      && cached.thinkingKey === thinkingKey
    ) {
      return cached.lines;
    }

    if (!this.hasResolvedUserName) {
      this.resolvedUserName = resolveDisplayUser();
      this.hasResolvedUserName = true;
    }

    const lines = renderClaudeHeader({
      width: safeWidth,
      version: this.options.version,
      cwd: this.options.cwd,
      home: this.options.home,
      userName: this.resolvedUserName,
      modelId,
      thinking,
      branch,
      keybindings,
      expandKey,
      thinkingKey,
      theme,
    });
    this.cached = { width: safeWidth, theme, themeKey, modelId, thinking, branch, expandKey, thinkingKey, lines };
    return lines;
  }

  invalidate(): void {
    this.cached = undefined;
  }
}

interface CachedEditorFrame {
  sourceFrame: object;
  width: number;
  empty: boolean;
  bashMode: boolean;
  reservedLeftCols: number;
  tintBashCursor: boolean;
  theme: Theme;
  themeKey: string;
  lines: string[];
}

export class ClaudeEditor extends ProfileEditor {
  private cachedFrame: CachedEditorFrame | undefined;
  private readonly lineCache = createClaudeEditorLineCache();

  override invalidate(): void {
    this.cachedFrame = undefined;
    clearClaudeEditorLineCache(this.lineCache);
    super.invalidate();
  }

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];

    const theme = this.getTheme();
    const empty = this.isEmptyDraft();
    const bashMode = this.isBashDraft();
    const editorPaddingX = this.getEditorPaddingX(1);
    const reservedLeftCols = safeWidth > 6 ? (editorPaddingX === 0 ? 3 : 2) : 0;
    const frame = this.renderFrameWithLeftReserve(safeWidth, reservedLeftCols);
    const noColor = isNoColorEnv();
    const tintBashCursor = !this.showsHardwareCursor() && !noColor;
    const themeKey = editorThemeKey(theme);

    const cached = this.cachedFrame;
    if (
      !this.isShowingAutocomplete()
      && cached !== undefined
      && cached.sourceFrame === frame
      && cached.width === safeWidth
      && cached.empty === empty
      && cached.bashMode === bashMode
      && cached.reservedLeftCols === reservedLeftCols
      && cached.tintBashCursor === tintBashCursor
      && cached.theme === theme
      && cached.themeKey === themeKey
    ) {
      return cached.lines.slice();
    }

    const rendered = renderClaudeEditorFrame(
      frame.lines,
      frame.bottomBorderIndex,
      safeWidth,
      theme,
      empty,
      bashMode,
      reservedLeftCols,
      tintBashCursor,
      this.lineCache,
      themeKey,
    );

    if (!this.isShowingAutocomplete()) {
      this.cachedFrame = {
        sourceFrame: frame,
        width: safeWidth,
        empty,
        bashMode,
        reservedLeftCols,
        tintBashCursor,
        theme,
        themeKey,
        lines: rendered,
      };
      return rendered.slice();
    }
    this.cachedFrame = undefined;
    return rendered;
  }
}
