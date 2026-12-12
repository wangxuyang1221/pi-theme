import type { Component } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { getToolThemeFingerprint } from "../../../shared/ui/theme-fingerprint.js";
import { ProfileEditor } from "../../../shared/ui/profile-editor.js";
import type { HeaderOptions } from "../../../shared/ui/ui-options.js";
import { normalizeWidth } from "../../../shared/ui/layout.js";
import { bindingText } from "../../../shared/ui/keybinding-hints.js";
import { renderClaudeEditorFrame, renderClaudeHeader, resolveDisplayUser } from "./claude-components.js";
export { ClaudeFooter } from "./footer.js";

export class ClaudeHeader implements Component {
  private readonly userName: string | undefined;
  private cached: {
    width: number;
    palette: string;
    modelId: string;
    thinking: string;
    branch: string | null;
    expandKey: string;
    thinkingKey: string;
    lines: string[];
  } | undefined;

  constructor(private readonly options: HeaderOptions) {
    this.userName = options.userName ?? resolveDisplayUser();
  }

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];

    const theme = this.options.getTheme();
    const palette = getToolThemeFingerprint(theme);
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
      && cached.palette === palette
      && cached.modelId === modelId
      && cached.thinking === thinking
      && cached.branch === branch
      && cached.expandKey === expandKey
      && cached.thinkingKey === thinkingKey
    ) {
      return cached.lines;
    }

    const lines = renderClaudeHeader({
      width: safeWidth,
      version: this.options.version,
      cwd: this.options.cwd,
      home: this.options.home,
      userName: this.userName,
      modelId,
      thinking,
      branch,
      keybindings,
      expandKey,
      thinkingKey,
      theme,
    });
    this.cached = { width: safeWidth, palette, modelId, thinking, branch, expandKey, thinkingKey, lines };
    return lines;
  }

  invalidate(): void {
    this.cached = undefined;
  }
}

export class ClaudeEditor extends ProfileEditor {
  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];

    const theme = this.getTheme();
    const empty = this.isEmptyDraft();
    const editorPaddingX = this.getEditorPaddingX(1);
    const reservedLeftCols = safeWidth > 6 ? (editorPaddingX === 0 ? 3 : 2) : 0;
    const { lines, bottomBorderIndex } = this.renderFrameWithLeftReserve(safeWidth, reservedLeftCols);
    const noColor = Boolean(process.env.NO_COLOR && process.env.NO_COLOR.length > 0);
    return renderClaudeEditorFrame(
      lines,
      bottomBorderIndex,
      safeWidth,
      theme,
      empty,
      this.isBashDraft(),
      reservedLeftCols,
      !this.showsHardwareCursor() && !noColor,
    );
  }
}
