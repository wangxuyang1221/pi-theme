import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, foregroundAnsi, rgbColor } from "@earendil-works/pi-tui";
import { fitToWidth, type FitToWidthOptions } from "../../../shared/ui/layout.js";
import { isNoColorEnv } from "../../../shared/ui/service-tier.js";

export type RgbTuple = readonly [number, number, number];
export type ColorMode = "truecolor" | "256color";

const SGR_RE = /\x1b\[[0-9;]*m/g;

/** Neutral-cool slate surface used by the compact 1-row user message Razor Strip (`#232934`). */
export const USER_STRIP_SURFACE_RGB: RgbTuple = [35, 41, 52];

/** Observed Antigravity CLI (agy 1.5.28) prism palette stops. */
export const AG_PRISM = {
  gold: [219, 177, 49] as const,
  goldLeaf: [196, 184, 58] as const,
  amberOrange: [230, 162, 47] as const,
  tangerine: [242, 146, 46] as const,
  orangeCoral: [241, 117, 58] as const,
  coral: [240, 88, 59] as const,
  coralViolet: [196, 91, 114] as const,
  violet: [153, 93, 168] as const,
  indigo: [131, 115, 176] as const,
  blueViolet: [93, 124, 214] as const,
  electricBlue: [56, 134, 251] as const,
  googleBlue: [66, 133, 244] as const,
  leaf: [158, 195, 69] as const,
  green: [124, 194, 81] as const,
  mint: [109, 198, 148] as const,
  mintSky: [106, 192, 196] as const,
  sky: [103, 185, 244] as const,
  lightHead: [174, 203, 250] as const,
  deepTail: [51, 103, 214] as const,
  track: [44, 51, 62] as const,
} as const;

export type PrismColorKey = keyof typeof AG_PRISM;

export function isNoColor(): boolean {
  return isNoColorEnv();
}

export function isReducedMotion(): boolean {
  return process.env.ANTIGRAVITY_REDUCED_MOTION === "1" || process.env.REDUCED_MOTION === "1";
}

export function colorModeOf(theme: Theme): ColorMode {
  return typeof theme.getColorMode === "function" && theme.getColorMode() === "256color"
    ? "256color"
    : "truecolor";
}

export function rgbFg(rgb: RgbTuple, text: string, mode: ColorMode, noColor = isNoColor()): string {
  if (!text || noColor) return text;
  const seq = foregroundAnsi(rgbColor(rgb[0], rgb[1], rgb[2]), mode);
  return seq ? `${seq}${text}\x1b[39m` : text;
}

export function rgbBgAnsi(rgb: RgbTuple, mode: ColorMode, noColor = isNoColor()): string {
  if (noColor) return "";
  return backgroundAnsi(rgbColor(rgb[0], rgb[1], rgb[2]), mode);
}

export interface AgPainter {
  readonly theme: Theme;
  readonly noColor: boolean;
  readonly colorMode: ColorMode;
  fg(token: ThemeColor, text: string): string;
  bg(token: ThemeBg, text: string): string;
  bold(text: string): string;
  rgb(tuple: RgbTuple, text: string): string;
}

export function agPaint(theme: Theme): AgPainter {
  const noColor = isNoColor();
  const colorMode = colorModeOf(theme);
  return {
    theme,
    noColor,
    colorMode,
    fg(token, text) {
      if (!text || noColor) return text;
      return theme.fg(token, text);
    },
    bg(token, text) {
      if (!text || noColor) return text;
      return theme.bg(token, text);
    },
    bold(text) {
      if (!text || noColor) return text;
      return theme.bold(text);
    },
    rgb(tuple, text) {
      return rgbFg(tuple, text, colorMode, noColor);
    },
  };
}

/**
 * Width-fitting wrapper that prevents Pi TUI's `truncateToWidth` from injecting `\x1b[0m`
 * around ellipses when `NO_COLOR=1` is active, while keeping APC cursor markers intact.
 */
export function fitText(text: string, width: number, options?: FitToWidthOptions): string {
  const fitted = fitToWidth(text, width, options);
  return isNoColor() ? fitted.replace(SGR_RE, "") : fitted;
}

export function formatTokens(count: number): string {
  const safe = Math.max(0, Math.round(count));
  if (safe < 1_000) return String(safe);
  if (safe < 100_000) {
    const val = (safe / 1_000).toFixed(1);
    return val.endsWith(".0") ? `${val.slice(0, -2)}k` : `${val}k`;
  }
  if (safe < 1_000_000) return `${Math.round(safe / 1_000)}k`;
  const val = (safe / 1_000_000).toFixed(1);
  return val.endsWith(".0") ? `${val.slice(0, -2)}M` : `${val}M`;
}

export const THINKING_LEVEL_ORDER = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export const THINKING_TOKENS: Readonly<Record<string, ThemeColor>> = {
  off: "thinkingOff",
  minimal: "thinkingMinimal",
  low: "thinkingLow",
  medium: "thinkingMedium",
  high: "thinkingHigh",
  xhigh: "thinkingXhigh",
  max: "thinkingMax",
};

export function thinkingTokenOf(level: string): ThemeColor {
  return THINKING_TOKENS[level] ?? "dim";
}
