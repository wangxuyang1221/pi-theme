import type { FooterOptions } from "../../../shared/ui/ui-options.js";
import { sanitizeStatus } from "../../../shared/ui/footer-status.js";
import {
  isNoColorEnv,
  speedBadgePaintSignature,
  type ActiveServiceTier,
  type SpeedIconStyle,
} from "../../../shared/ui/service-tier.js";
import type { Component } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { bindingText } from "../../../shared/ui/keybinding-hints.js";
import { normalizeWidth } from "../../../shared/ui/layout.js";
import { renderClaudeFooter } from "./claude-components.js";
import { createThemeKeyMemo } from "./claude-palette.js";

const SHORT_ESCAPE_OPTS = { shortEscape: true } as const;

/** Every theme color `renderClaudeFooter` paints, including `fgRgb` fallbacks. */
const FOOTER_THEME_TOKENS = ["dim", "muted", "warning", "error", "accent", "bashMode", "text"] as const;

const footerColorThemeKey = createThemeKeyMemo("cf", (theme) => {
  let payload = `${theme.getColorMode()}\0${speedBadgePaintSignature(theme)}`;
  for (let i = 0; i < FOOTER_THEME_TOKENS.length; i++) {
    payload += `\0${theme.fg(FOOTER_THEME_TOKENS[i]!, "x")}`;
  }
  return payload;
});

interface CachedFooter {
  width: number;
  modelId: string;
  thinking: string;
  branch: string | null;
  contextPercent: number | null | undefined;
  rate: string | undefined;
  bashMode: boolean;
  rawStatus: string;
  speedTier: ActiveServiceTier | undefined;
  speedIconStyle: SpeedIconStyle | undefined;
  thinkingKey: string;
  interruptKey: string;
  theme: Theme;
  appearance: string;
  themeKey: string;
  lines: string[];
}

export class ClaudeFooter implements Component {
  private unsubscribeBranch?: () => void;
  private cached?: CachedFooter;

  constructor(private readonly options: FooterOptions) {}

  setBranchSubscription(unsubscribe: () => void): void {
    this.unsubscribeBranch?.();
    this.unsubscribeBranch = unsubscribe;
  }

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];
    const theme = this.options.getTheme();
    const keybindings = this.options.getKeybindings?.();
    const speed = this.options.getSpeed?.();
    const speedTier = speed?.tier;
    const speedIconStyle = speed?.iconStyle;
    const modelId = this.options.getModelId() ?? "No model";
    const thinking = this.options.getThinkingLevel();
    const branch = this.options.getBranch();
    const contextPercent = this.options.getContextUsage()?.percent;
    const rate = this.options.getRate?.();
    const bashMode = this.options.isBashMode?.() ?? false;
    const rawStatus = this.options.getExtensionStatuses().get("status") ?? "";
    // Resolve hint text by value: hosts may rebind keys in place on the same manager.
    const thinkingKey = bindingText(keybindings, "app.thinking.cycle");
    const interruptKey = bindingText(keybindings, "app.interrupt", SHORT_ESCAPE_OPTS);
    const noColor = isNoColorEnv();
    const appearance = theme.appearance ?? "dark";
    const themeKey = noColor ? "nc" : footerColorThemeKey(theme);

    const cached = this.cached;
    if (
      cached !== undefined
      && cached.width === safeWidth
      && cached.modelId === modelId
      && cached.thinking === thinking
      && cached.branch === branch
      && Object.is(cached.contextPercent, contextPercent)
      && cached.rate === rate
      && cached.bashMode === bashMode
      && cached.rawStatus === rawStatus
      && cached.speedTier === speedTier
      && cached.speedIconStyle === speedIconStyle
      && cached.thinkingKey === thinkingKey
      && cached.interruptKey === interruptKey
      && cached.theme === theme
      && cached.appearance === appearance
      && cached.themeKey === themeKey
    ) {
      return cached.lines.slice();
    }

    const lines = renderClaudeFooter({
      width: safeWidth,
      modelId,
      thinking,
      branch,
      contextPercent,
      rate,
      bashMode,
      status: rawStatus ? sanitizeStatus(rawStatus) : "",
      statusSanitized: true,
      speed,
      keybindings,
      thinkingKey,
      interruptKey,
      theme,
    });
    this.cached = {
      width: safeWidth,
      modelId,
      thinking,
      branch,
      contextPercent,
      rate,
      bashMode,
      rawStatus,
      speedTier,
      speedIconStyle,
      thinkingKey,
      interruptKey,
      theme,
      appearance,
      themeKey,
      lines,
    };
    return lines.slice();
  }

  invalidate(): void {
    this.cached = undefined;
  }

  dispose(): void {
    this.unsubscribeBranch?.();
    this.unsubscribeBranch = undefined;
  }
}
