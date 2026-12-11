import type { Theme } from "@earendil-works/pi-coding-agent";
import { measureVisibleWidth } from "../../../shared/ui/layout.js";
import { getThemeMemoToken } from "../../../shared/ui/syntax-palette.js";

export const CLAUDE_RGB = {
  terracotta: [222, 127, 93],
  terracottaBright: [246, 178, 144],
  terracottaMid: [235, 152, 118],
  modePurple: [184, 166, 232],
  bashPink: [234, 138, 184],
  gitPink: [245, 194, 231],
  brightWhite: [242, 242, 246],
} as const;

const TERRACOTTA_ANSI = `\x1b[38;2;${CLAUDE_RGB.terracotta[0]};${CLAUDE_RGB.terracotta[1]};${CLAUDE_RGB.terracotta[2]}m`;
const TERRACOTTA_MID_ANSI = `\x1b[38;2;${CLAUDE_RGB.terracottaMid[0]};${CLAUDE_RGB.terracottaMid[1]};${CLAUDE_RGB.terracottaMid[2]}m`;
const TERRACOTTA_BRIGHT_ANSI = `\x1b[38;2;${CLAUDE_RGB.terracottaBright[0]};${CLAUDE_RGB.terracottaBright[1]};${CLAUDE_RGB.terracottaBright[2]}m`;

const RGB_FG_PREFIX = new WeakMap<readonly [number, number, number], string>([
  [CLAUDE_RGB.terracotta, TERRACOTTA_ANSI],
  [CLAUDE_RGB.terracottaBright, TERRACOTTA_BRIGHT_ANSI],
  [CLAUDE_RGB.terracottaMid, TERRACOTTA_MID_ANSI],
  [CLAUDE_RGB.modePurple, `\x1b[38;2;${CLAUDE_RGB.modePurple[0]};${CLAUDE_RGB.modePurple[1]};${CLAUDE_RGB.modePurple[2]}m`],
  [CLAUDE_RGB.bashPink, `\x1b[38;2;${CLAUDE_RGB.bashPink[0]};${CLAUDE_RGB.bashPink[1]};${CLAUDE_RGB.bashPink[2]}m`],
  [CLAUDE_RGB.gitPink, `\x1b[38;2;${CLAUDE_RGB.gitPink[0]};${CLAUDE_RGB.gitPink[1]};${CLAUDE_RGB.gitPink[2]}m`],
  [CLAUDE_RGB.brightWhite, `\x1b[38;2;${CLAUDE_RGB.brightWhite[0]};${CLAUDE_RGB.brightWhite[1]};${CLAUDE_RGB.brightWhite[2]}m`],
]);

export function fgRgb(
  rgb: readonly [number, number, number],
  text: string,
  theme: Theme,
  fallback: "accent" | "warning" | "muted" | "text" | "bashMode" = "accent",
): string {
  if (theme.getColorMode() !== "truecolor") {
    return theme.fg(fallback, text);
  }
  const prefix = RGB_FG_PREFIX.get(rgb) ?? `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
  return `${prefix}${text}\x1b[39m`;
}

interface ShimmerCacheEntry {
  readonly chars: readonly string[];
  readonly period: number;
  readonly frames: Array<string | undefined>;
}

const MAX_SHIMMER_CACHE_TEXTS = 32;
const shimmerCache = new Map<string, ShimmerCacheEntry>();

function buildShimmerFrame(chars: readonly string[], center: number): string {
  let out = "";
  for (let index = 0; index < chars.length; index++) {
    const dist = Math.abs(index - center);
    const prefix =
      dist === 0
        ? TERRACOTTA_BRIGHT_ANSI
        : dist === 1
          ? TERRACOTTA_MID_ANSI
          : TERRACOTTA_ANSI;
    out += `${prefix}${chars[index]!}`;
  }
  return `${out}\x1b[39m`;
}

/** Render Claude Code's left-to-right terracotta shimmer wave across a working verb. */
export function renderShimmerText(text: string, step: number, theme: Theme): string {
  if (theme.getColorMode() !== "truecolor") {
    return theme.fg("accent", text);
  }
  let entry = shimmerCache.get(text);
  if (entry === undefined) {
    if (shimmerCache.size >= MAX_SHIMMER_CACHE_TEXTS) {
      shimmerCache.clear();
    }
    const chars = Array.from(text);
    const period = chars.length + 10;
    entry = { chars, period, frames: new Array<string | undefined>(period) };
    shimmerCache.set(text, entry);
  }
  const phase = step % entry.period;
  if (phase >= 0 && phase < entry.period) {
    let cached = entry.frames[phase];
    if (cached === undefined) {
      cached = buildShimmerFrame(entry.chars, phase - 3);
      entry.frames[phase] = cached;
    }
    return cached;
  }
  return buildShimmerFrame(entry.chars, phase - 3);
}

/** Fast display width with exact fallback to host `visibleWidth`. */
export const measureWidth = measureVisibleWidth;

const MAX_INTERNED_THEME_KEYS = 4096;
const FG_PAIR_SENTINEL = "\0";
const fgPairByToken = new WeakMap<object, Map<string, readonly [string, string]>>();

/**
 * Return cached `[open, close]` ANSI wrappers for `theme.fg(color, text)` on unmodified
 * host `Theme` instances (including Pi's global `theme` Proxy), or `undefined` for custom stubs.
 */
export function getThemeFgPair(
  theme: Theme,
  color: Parameters<Theme["fg"]>[0],
  themeToken: object | undefined = getThemeMemoToken(theme),
): readonly [string, string] | undefined {
  if (themeToken === undefined) return undefined;
  let byColor = fgPairByToken.get(themeToken);
  let pair = byColor?.get(color);
  if (pair === undefined) {
    const sample = theme.fg(color, FG_PAIR_SENTINEL);
    const idx = sample.indexOf(FG_PAIR_SENTINEL);
    if (idx === -1) return undefined;
    pair = [sample.slice(0, idx), sample.slice(idx + 1)] as const;
    if (byColor === undefined) {
      byColor = new Map();
      fgPairByToken.set(themeToken, byColor);
    }
    byColor.set(color, pair);
  }
  return pair;
}

/**
 * Memoize compact theme fingerprints per unmodified host `Theme` instance and Pi's
 * global `theme` Proxy while always probing custom proxies, stubs, and monkey-patched themes live.
 */
export function createThemeKeyMemo(
  prefix: string,
  computePayload: (theme: Theme) => string,
): (theme: Theme) => string {
  const idByToken = new WeakMap<object, string>();
  const idByPayload = new Map<string, string>();
  let nextId = 0;

  return (theme: Theme): string => {
    const token = getThemeMemoToken(theme);
    let id = token !== undefined ? idByToken.get(token) : undefined;
    if (id === undefined) {
      const payload = computePayload(theme);
      id = idByPayload.get(payload);
      if (id === undefined) {
        if (idByPayload.size >= MAX_INTERNED_THEME_KEYS) {
          idByPayload.clear();
        }
        id = `${prefix}${nextId++}`;
        idByPayload.set(payload, id);
      }
      if (token !== undefined) {
        idByToken.set(token, id);
      }
    }
    return id;
  };
}
