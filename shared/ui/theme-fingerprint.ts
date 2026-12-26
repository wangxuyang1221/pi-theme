import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import { isNoColor } from "./no-color.js";
import { getEditSyntaxFingerprint, highlightGrammarEpoch, paletteKey } from "./syntax-palette.js";

export type ColorMode = "truecolor" | "256color";

export function colorModeOf(theme: Theme): ColorMode {
  return typeof theme.getColorMode === "function" && theme.getColorMode() === "256color"
    ? "256color"
    : "truecolor";
}

const TOOL_FG_TOKENS: readonly ThemeColor[] = [
  "text",
  "dim",
  "muted",
  "accent",
  "success",
  "warning",
  "error",
  "toolTitle",
  "toolOutput",
  "thinkingHigh",
  "borderMuted",
  "mdCode",
];

const TOOL_BG_TOKENS: readonly ThemeBg[] = [
  "toolPendingBg",
  "toolSuccessBg",
  "toolErrorBg",
  "selectedBg",
];

export interface ThemeFingerprintOptions {
  syntax?: boolean;
  extra?: string;
}

/**
 * Complete value fingerprint of every theme attribute that tool and codemode
 * renderers depend on, ensuring mounted cached views stay byte-identical to
 * fresh views after single-token or color-mode theme switches.
 */
export function getToolThemeFingerprint(
  theme: Theme,
  options: ThemeFingerprintOptions = {},
): string {
  const palette = paletteKey(theme);
  if (palette) {
    const syntax = options.syntax ? highlightGrammarEpoch(theme) : "";
    return [palette, theme.name, theme.appearance, isNoColor(), syntax, options.extra].join("\0");
  }
  const mode = colorModeOf(theme);
  const noColor = isNoColor() ? "1" : "0";
  const fg = TOOL_FG_TOKENS.map((token) => theme.fg(token, "x")).join("");
  const bold = theme.bold("x");
  const diffFg = typeof theme.getFgAnsi === "function" ? theme.getFgAnsi("toolDiffContext") : "";
  const bg = typeof theme.getBgAnsi === "function"
    ? TOOL_BG_TOKENS.map((token) => theme.getBgAnsi(token)).join("\0")
    : "";
  const syntax = options.syntax ? getEditSyntaxFingerprint(theme) : "";
  const extra = options.extra ?? "";
  return [
    mode,
    noColor,
    theme.name ?? "",
    theme.appearance ?? "",
    fg,
    bold,
    diffFg,
    bg,
    syntax,
    extra,
  ].join("\0");
}
