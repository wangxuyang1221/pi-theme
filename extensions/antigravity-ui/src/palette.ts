import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import { foregroundAnsi, rgbColor } from "@earendil-works/pi-tui";
import { fitToWidth, measureVisibleWidth, type FitToWidthOptions } from "../../../shared/ui/layout.js";
import { isNoColorEnv } from "../../../shared/ui/service-tier.js";
import { getThemeMemoToken } from "../../../shared/ui/theme-fingerprint.js";

export { getThemeMemoToken, measureVisibleWidth };

export const ELLIPSIS_OPT: FitToWidthOptions = { ellipsis: "…" };
export const PAD_OPT: FitToWidthOptions = { pad: true };
export const PAD_ELLIPSIS_OPT: FitToWidthOptions = { pad: true, ellipsis: "…" };

const SPACES_BLOCK = " ".repeat(256);

export function spaces(count: number): string {
  if (count <= 0) return "";
  return count <= SPACES_BLOCK.length ? SPACES_BLOCK.slice(0, count) : " ".repeat(count);
}

export type RgbTuple = readonly [number, number, number];
export type ColorMode = "truecolor" | "256color";

const SGR_RE = /\x1b\[[0-9;]*m/g;
const RGB_256_CACHE_LIMIT = 1024;
const rgb256SeqCache = new Map<number, string>();

interface AgPainterSlots {
  tcColor?: AgPainter;
  tcNoColor?: AgPainter;
  c256Color?: AgPainter;
  c256NoColor?: AgPainter;
}

const painterCache = new WeakMap<Theme, AgPainterSlots>();

export interface PlainFgWrap {
  readonly open: string;
  readonly close: string;
}

const plainFgWrapCache = new WeakMap<object, Map<ThemeColor, PlainFgWrap | null>>();

/**
 * Resolve immutable `(open, close)` foreground wrap strings for a token on an unmodified
 * host `Theme` (cached per frozen `colors` token). Returns `undefined` for stubs/monkey-patched
 * themes or non-standard wrap formats so callers fall back to `paint.fg`.
 */
export function getPlainFgWrap(
  theme: Theme,
  token: ThemeColor,
  themeToken: object | null | undefined = getThemeMemoToken(theme),
): PlainFgWrap | undefined {
  if (!themeToken) return undefined;
  let tokenMap = plainFgWrapCache.get(themeToken);
  if (!tokenMap) {
    tokenMap = new Map<ThemeColor, PlainFgWrap | null>();
    plainFgWrapCache.set(themeToken, tokenMap);
  }
  const cached = tokenMap.get(token);
  if (cached !== undefined) return cached ?? undefined;
  const sample = theme.fg(token, "x");
  const xIdx = sample.indexOf("x");
  const wrap: PlainFgWrap | null = xIdx >= 0 && sample.indexOf("x", xIdx + 1) === -1
    ? { open: sample.slice(0, xIdx), close: sample.slice(xIdx + 1) }
    : null;
  tokenMap.set(token, wrap);
  return wrap ?? undefined;
}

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

export function rgbFgPrefix(rgb: RgbTuple, mode: ColorMode): string {
  const r = rgb[0];
  const g = rgb[1];
  const b = rgb[2];
  if (
    (r | 0) === r && (g | 0) === g && (b | 0) === b
    && r >= 0 && r <= 255
    && g >= 0 && g <= 255
    && b >= 0 && b <= 255
  ) {
    if (mode === "truecolor") {
      return `\x1b[38;2;${r};${g};${b}m`;
    }
    const packed = (r << 16) | (g << 8) | b;
    let seq = rgb256SeqCache.get(packed);
    if (seq === undefined) {
      seq = foregroundAnsi(rgbColor(r, g, b), mode);
      if (rgb256SeqCache.size >= RGB_256_CACHE_LIMIT) rgb256SeqCache.clear();
      rgb256SeqCache.set(packed, seq);
    }
    return seq;
  }
  return foregroundAnsi(rgbColor(r, g, b), mode);
}

export function rgbFg(rgb: RgbTuple, text: string, mode: ColorMode, noColor = isNoColor()): string {
  if (!text || noColor) return text;
  const seq = rgbFgPrefix(rgb, mode);
  return seq ? `${seq}${text}\x1b[39m` : text;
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

function createAgPainter(theme: Theme, colorMode: ColorMode, noColor: boolean): AgPainter {
  if (noColor) {
    return {
      theme,
      noColor: true,
      colorMode,
      fg(_token, text) {
        return text;
      },
      bg(_token, text) {
        return text;
      },
      bold(text) {
        return text;
      },
      rgb(_tuple, text) {
        return text;
      },
    };
  }
  return {
    theme,
    noColor: false,
    colorMode,
    fg(token, text) {
      if (!text) return text;
      return theme.fg(token, text);
    },
    bg(token, text) {
      if (!text) return text;
      return theme.bg(token, text);
    },
    bold(text) {
      if (!text) return text;
      return theme.bold(text);
    },
    rgb(tuple, text) {
      return rgbFg(tuple, text, colorMode, false);
    },
  };
}

export function agPaint(theme: Theme): AgPainter {
  const noColor = isNoColor();
  const colorMode = colorModeOf(theme);
  if (!theme || typeof theme !== "object") {
    return createAgPainter(theme, colorMode, noColor);
  }
  let slots = painterCache.get(theme);
  if (!slots) {
    slots = {};
    painterCache.set(theme, slots);
  }
  if (colorMode === "truecolor") {
    if (noColor) {
      return slots.tcNoColor ?? (slots.tcNoColor = createAgPainter(theme, colorMode, true));
    }
    return slots.tcColor ?? (slots.tcColor = createAgPainter(theme, colorMode, false));
  }
  if (noColor) {
    return slots.c256NoColor ?? (slots.c256NoColor = createAgPainter(theme, colorMode, true));
  }
  return slots.c256Color ?? (slots.c256Color = createAgPainter(theme, colorMode, false));
}

/**
 * Width-fitting wrapper when the caller already resolved `noColor`, avoiding a
 * redundant `NO_COLOR` env check and guarding `SGR_RE` when no ESC is present.
 */
export function fitTextNoColor(
  text: string,
  width: number,
  noColor: boolean,
  options?: FitToWidthOptions,
): string {
  const fitted = fitToWidth(text, width, options);
  if (!noColor) return fitted;
  return fitted.includes("\x1b") ? fitted.replace(SGR_RE, "") : fitted;
}

/**
 * Width-fitting wrapper that prevents Pi TUI's `truncateToWidth` from injecting `\x1b[0m`
 * around ellipses when `NO_COLOR=1` is active, while keeping APC cursor markers intact.
 */
export function fitText(text: string, width: number, options?: FitToWidthOptions): string {
  return fitTextNoColor(text, width, isNoColor(), options);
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
