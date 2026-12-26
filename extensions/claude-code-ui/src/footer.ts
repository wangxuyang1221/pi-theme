import type { FooterOptions } from "../../../shared/ui/ui-options.js";
import { sanitizeStatus } from "../../../shared/ui/footer-status.js";
import { isNoColor } from "../../../shared/ui/no-color.js";
import { speedBadgePaintSignature } from "../../../shared/ui/service-tier.js";
import type { Component } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { bindingText } from "../../../shared/ui/keybinding-hints.js";
import { normalizeWidth } from "../../../shared/ui/layout.js";
import { renderClaudeFooter } from "./claude-components.js";

/** Every theme color `renderClaudeFooter` paints, including `fgRgb` fallbacks. */
const FOOTER_THEME_TOKENS = ["dim", "muted", "warning", "error", "accent", "bashMode", "text"] as const;

function footerThemeKey(theme: Theme): string {
  const noColor = isNoColor() ? "1" : "0";
  const parts = [
    theme.getColorMode(),
    theme.appearance ?? "dark",
    noColor,
    speedBadgePaintSignature(theme),
  ];
  if (noColor === "0") {
    for (const token of FOOTER_THEME_TOKENS) {
      parts.push(theme.fg(token, "x"));
    }
  }
  return parts.join("\0");
}

type FooterInputs = readonly [
  width: number,
  modelId: string,
  thinking: string,
  branch: string | null,
  contextPercent: number | null | undefined,
  rate: string | undefined,
  bashMode: boolean,
  rawStatus: string,
  speedKey: string,
  thinkingKey: string,
  interruptKey: string,
  theme: Theme,
  themeKey: string,
];

export class ClaudeFooter implements Component {
  private unsubscribeBranch?: () => void;
  private cached?: { inputs: FooterInputs; lines: string[] };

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
    const speedKey = speed ? `${speed.tier}:${speed.iconStyle}` : "";
    const inputs: FooterInputs = [
      safeWidth,
      this.options.getModelId() ?? "No model",
      this.options.getThinkingLevel(),
      this.options.getBranch(),
      this.options.getContextUsage()?.percent,
      this.options.getRate?.(),
      this.options.isBashMode?.() ?? false,
      this.options.getExtensionStatuses().get("status") ?? "",
      speedKey,
      // Resolve hint text by value: hosts may rebind keys in place on the same manager.
      bindingText(keybindings, "app.thinking.cycle"),
      bindingText(keybindings, "app.interrupt", { shortEscape: true }),
      theme,
      footerThemeKey(theme),
    ];
    const cached = this.cached;
    if (cached && cached.inputs.every((value, index) => Object.is(value, inputs[index]))) {
      return cached.lines.slice();
    }

    const [, modelId, thinking, branch, contextPercent, rate, bashMode, rawStatus] = inputs;
    const lines = renderClaudeFooter({
      width: safeWidth,
      modelId,
      thinking,
      branch,
      contextPercent,
      rate,
      bashMode,
      status: sanitizeStatus(rawStatus),
      speed,
      keybindings,
      theme,
    });
    this.cached = { inputs, lines };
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
