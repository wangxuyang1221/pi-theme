import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  backgroundAnsi,
  colorToRgb,
  foregroundAnsi,
  indexedColor,
  rgbColor,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { getThemeMemoToken } from "../../../shared/ui/theme-fingerprint.js";
import type { ToolStatus } from "../../../shared/ui/tool-status.js";

export type RgbTuple = readonly [number, number, number];

const ANSI_FOREGROUND_RESET = "\x1b[39m";
let graphemeSegmenter: Intl.Segmenter | undefined;
function getGraphemeSegmenter(): Intl.Segmenter {
  graphemeSegmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return graphemeSegmenter;
}
const RTL_OR_ARABIC_NUM_RE = /[\u0590-\u08FF\u200F\u202B\u202E\u2067\uFB1D-\uFDFF\uFE70-\uFEFF\u0660-\u0669\u06F0-\u06F9]/u;

// Codex CLI v0.172.0 reference canvas when terminal background is unknown.
const DARK_CANVAS_RGB: RgbTuple = [24, 24, 27];
const LIGHT_CANVAS_RGB: RgbTuple = [255, 255, 255];
const DEFAULT_TEXT_RGB: RgbTuple = [228, 228, 231];
const LIGHT_MAX_EFFORT_RGB: RgbTuple = [176, 98, 0];

// Codex CLI v0.172.0 status-line softening parameters (status_line_style.rs:19-20).
const STATUS_LINE_SATURATION_PERCENT = 85;
const STATUS_LINE_BRIGHTNESS_PERCENT = 100;

// Codex CLI v0.172.0 summary_shimmer timings (summary_shimmer.rs:26-28).
export const SUMMARY_SHIMMER_DELAY_MS = 600;
export const SUMMARY_SHIMMER_SWEEP_MS = 1000;
export const SUMMARY_SHIMMER_INTERVAL_MS = 4000;

// Codex CLI v0.172.0 bullet shimmer timings (shimmer.rs:27-36, motion.rs:112).
export const BULLET_SHIMMER_PERIOD_MS = 2000;
export const BULLET_SHIMMER_STEPS = 21;
export const BULLET_BLINK_MS = 600;

const MAX_SOFTENED_RGB_CACHE = 512;
const MAX_STATIC_SHIMMER_CACHE = 128;

const colorToRgbCache = new WeakMap<object, RgbTuple>();
const softenedColorCache = new WeakMap<object, { tc?: string; c256?: string }>();
const softenedRgbAnsiCache = new Map<number, string>();
const shimmerBulletCache = new WeakMap<
  object,
  { appearance: unknown; bullets: (string | undefined)[] }
>();
const staticSummaryShimmerCache = new Map<string, string>();

// Precomputed bullet shimmer blend weights for clamped distances 0..5 (dist >= 5 => 0):
// 0.5 * (1 + Math.cos(Math.PI * (dist / 5))) * 0.9.
const BULLET_ALPHA: readonly number[] = [
  0.9,
  0.5 * (1 + Math.cos(Math.PI * 0.2)) * 0.9,
  0.5 * (1 + Math.cos(Math.PI * 0.4)) * 0.9,
  0.5 * (1 + Math.cos(Math.PI * 0.6)) * 0.9,
  0.5 * (1 + Math.cos(Math.PI * 0.8)) * 0.9,
  0,
];

let darkComposerBgTc: string | undefined;
let darkComposerBg256: string | undefined;
let lightComposerBgTc: string | undefined;
let lightComposerBg256: string | undefined;
let lightMaxEffortFgTc: string | undefined;
let lightMaxEffortFg256: string | undefined;
let diffBg256DarkAdded: string | undefined;
let diffBg256DarkRemoved: string | undefined;
let diffBg256LightAdded: string | undefined;
let diffBg256LightRemoved: string | undefined;

const PROCESS_START_MS = Date.now();

export function processElapsedMs(nowMs = Date.now()): number {
  return Math.max(0, nowMs - PROCESS_START_MS);
}

export function isNoColor(): boolean {
  const value = process.env.NO_COLOR;
  return value !== undefined && value.length > 0;
}

export function isReducedMotion(): boolean {
  return process.env.CODEX_REDUCED_MOTION === "1" || process.env.REDUCED_MOTION === "1";
}

export function isLightRgb([r, g, b]: RgbTuple): boolean {
  return 0.299 * r + 0.587 * g + 0.114 * b > 128;
}

export function blendRgb(fg: RgbTuple, bg: RgbTuple, alpha: number): RgbTuple {
  const clamped = Math.max(0, Math.min(1, alpha));
  return [
    Math.floor(fg[0] * clamped + bg[0] * (1 - clamped)),
    Math.floor(fg[1] * clamped + bg[1] * (1 - clamped)),
    Math.floor(fg[2] * clamped + bg[2] * (1 - clamped)),
  ];
}

export function rgbOfToken(theme: Theme, token: ThemeColor, fallback: RgbTuple): RgbTuple {
  const resolved = theme.colors?.[token];
  if (!resolved) return fallback;
  if (typeof resolved === "object" && Object.isFrozen(resolved)) {
    let cached = colorToRgbCache.get(resolved);
    if (cached !== undefined) return cached;
    const rgb = colorToRgb(resolved);
    cached = [rgb.r, rgb.g, rgb.b];
    colorToRgbCache.set(resolved, cached);
    return cached;
  }
  const rgb = colorToRgb(resolved);
  return [rgb.r, rgb.g, rgb.b];
}

export function canvasBgRgb(theme: Theme): RgbTuple {
  return theme.appearance === "light" ? LIGHT_CANVAS_RGB : DARK_CANVAS_RGB;
}

/**
 * Codex CLI v0.172.0 composer fill (style.rs:361-372):
 * 12% white blend on dark surfaces (#333336 on #18181b), 4% black blend on light (#f4f4f4 on #ffffff).
 * Decoupled from `selectedBg` so Pi's Tree/Session selectors keep their own selection tint.
 */
export function colorModeOf(theme: Theme): "truecolor" | "256color" {
  return typeof theme.getColorMode === "function" ? theme.getColorMode() : "truecolor";
}

export function composerSurfaceBgAnsi(theme: Theme, noColor = isNoColor()): string {
  if (noColor) return "";
  const isTruecolor = colorModeOf(theme) === "truecolor";
  if (theme.appearance === "light") {
    if (isTruecolor) {
      return (lightComposerBgTc ??= backgroundAnsi(
        rgbColor(
          Math.floor(LIGHT_CANVAS_RGB[0] * 0.96),
          Math.floor(LIGHT_CANVAS_RGB[1] * 0.96),
          Math.floor(LIGHT_CANVAS_RGB[2] * 0.96),
        ),
        "truecolor",
      ));
    }
    return (lightComposerBg256 ??= backgroundAnsi(
      rgbColor(
        Math.floor(LIGHT_CANVAS_RGB[0] * 0.96),
        Math.floor(LIGHT_CANVAS_RGB[1] * 0.96),
        Math.floor(LIGHT_CANVAS_RGB[2] * 0.96),
      ),
      "256color",
    ));
  }
  if (isTruecolor) {
    return (darkComposerBgTc ??= backgroundAnsi(
      rgbColor(
        Math.floor(255 * 0.12 + DARK_CANVAS_RGB[0] * 0.88),
        Math.floor(255 * 0.12 + DARK_CANVAS_RGB[1] * 0.88),
        Math.floor(255 * 0.12 + DARK_CANVAS_RGB[2] * 0.88),
      ),
      "truecolor",
    ));
  }
  return (darkComposerBg256 ??= backgroundAnsi(
    rgbColor(
      Math.floor(255 * 0.12 + DARK_CANVAS_RGB[0] * 0.88),
      Math.floor(255 * 0.12 + DARK_CANVAS_RGB[1] * 0.88),
      Math.floor(255 * 0.12 + DARK_CANVAS_RGB[2] * 0.88),
    ),
    "256color",
  ));
}

/** Exact Codex v0.172.0 85% saturation luma-softening pass (status_line_style.rs:196-239). */
export function softenStatusLineRgb([r, g, b]: RgbTuple): RgbTuple {
  const luma = Math.floor((77 * r + 150 * g + 29 * b) / 256);
  const softenChannel = (channel: number) => {
    const softened = Math.floor(
      (channel * STATUS_LINE_SATURATION_PERCENT + luma * (100 - STATUS_LINE_SATURATION_PERCENT) + 50) / 100,
    );
    return Math.floor((softened * STATUS_LINE_BRIGHTNESS_PERCENT + 50) / 100);
  };
  return [softenChannel(r), softenChannel(g), softenChannel(b)];
}

const STATUS_LINE_FALLBACK_RGB: Partial<Record<ThemeColor, RgbTuple>> = {
  syntaxType: [249, 226, 175],     // #f9e2af -> softened #f6e2b7
  syntaxString: [166, 227, 161],   // #a6e3a1 -> softened #abdfa7
  syntaxFunction: [137, 180, 250], // #89b4fa -> softened #8fb3ef
  syntaxNumber: [250, 179, 135],   // #fab387 -> softened #f2b590
};

function softenedAnsiForRgb(rgb: RgbTuple, mode: "truecolor" | "256color"): string {
  const key = ((mode === "truecolor" ? 1 : 0) << 24) | (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
  let ansi = softenedRgbAnsiCache.get(key);
  if (ansi === undefined) {
    if (softenedRgbAnsiCache.size >= MAX_SOFTENED_RGB_CACHE) {
      softenedRgbAnsiCache.clear();
    }
    const [r, g, b] = softenStatusLineRgb(rgb);
    ansi = foregroundAnsi(rgbColor(r, g, b), mode);
    softenedRgbAnsiCache.set(key, ansi);
  }
  return ansi;
}

export function paintSoftenedToken(theme: Theme, token: ThemeColor, text: string, noColor = isNoColor()): string {
  if (!text) return "";
  if (noColor) return theme.fg(token, text);
  const mode = colorModeOf(theme);
  const resolved = theme.colors?.[token];
  if (resolved && typeof resolved === "object" && Object.isFrozen(resolved)) {
    let entry = softenedColorCache.get(resolved);
    if (entry === undefined) {
      entry = {};
      softenedColorCache.set(resolved, entry);
    }
    let ansi = mode === "truecolor" ? entry.tc : entry.c256;
    if (ansi === undefined) {
      const rgb = rgbOfToken(theme, token, STATUS_LINE_FALLBACK_RGB[token] ?? DEFAULT_TEXT_RGB);
      ansi = softenedAnsiForRgb(rgb, mode);
      if (mode === "truecolor") entry.tc = ansi;
      else entry.c256 = ansi;
    }
    return `${ansi}${text}${ANSI_FOREGROUND_RESET}`;
  }
  const rgb = rgbOfToken(theme, token, STATUS_LINE_FALLBACK_RGB[token] ?? DEFAULT_TEXT_RGB);
  return `${softenedAnsiForRgb(rgb, mode)}${text}${ANSI_FOREGROUND_RESET}`;
}

/** Codex CLI v0.172.0 Max effort foreground tint (effort_ignition.rs:105-120). */
export function paintMaxEffortFg(theme: Theme, text: string, noColor = isNoColor()): string {
  if (noColor) return text;
  if (theme.appearance === "light") {
    const prefix = colorModeOf(theme) === "truecolor"
      ? (lightMaxEffortFgTc ??= foregroundAnsi(rgbColor(LIGHT_MAX_EFFORT_RGB[0], LIGHT_MAX_EFFORT_RGB[1], LIGHT_MAX_EFFORT_RGB[2]), "truecolor"))
      : (lightMaxEffortFg256 ??= foregroundAnsi(rgbColor(LIGHT_MAX_EFFORT_RGB[0], LIGHT_MAX_EFFORT_RGB[1], LIGHT_MAX_EFFORT_RGB[2]), "256color"));
    return `${prefix}${text}${ANSI_FOREGROUND_RESET}`;
  }
  return theme.fg("thinkingMax", text);
}

/** Codex CLI v0.172.0 Max effort prompt glyph color (effort_ignition.rs:105-120). */
export function paintMaxEffortPrompt(theme: Theme, glyph = "›", noColor = isNoColor()): string {
  return theme.bold(paintMaxEffortFg(theme, glyph, noColor));
}

export function containsRtlOrArabicNumber(text: string): boolean {
  return RTL_OR_ARABIC_NUM_RE.test(text);
}

function isPrintableAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

/**
 * Codex CLI v0.172.0 animated activity indicator (motion.rs:73-115, shimmer.rs:21-69).
 * Returns null in reduced motion when hiddenForReduced is true (Working row).
 */
export function shimmerBullet(
  processMs: number,
  theme: Theme,
  reducedMotion = isReducedMotion(),
  hiddenForReduced = true,
  noColor = isNoColor(),
): string | null {
  if (reducedMotion) {
    return hiddenForReduced ? null : theme.fg("dim", "•");
  }
  if (noColor) {
    const blinkOn = Math.floor(processMs / BULLET_BLINK_MS) % 2 === 0;
    return blinkOn ? "•" : "◦";
  }
  if (colorModeOf(theme) !== "truecolor") {
    const blinkOn = Math.floor(processMs / BULLET_BLINK_MS) % 2 === 0;
    return blinkOn ? theme.fg("text", "•") : theme.fg("dim", "◦");
  }
  const padding = 10;
  const pos = Math.floor(((processMs % BULLET_SHIMMER_PERIOD_MS) / BULLET_SHIMMER_PERIOD_MS) * BULLET_SHIMMER_STEPS);
  const dist = Math.abs(padding - pos);
  const distClamped = dist <= 5 ? dist : 5;

  const themeToken = getThemeMemoToken(theme);
  let memoEntry: { appearance: unknown; bullets: (string | undefined)[] } | undefined;
  if (themeToken !== undefined) {
    const appearance = theme.appearance;
    memoEntry = shimmerBulletCache.get(themeToken);
    if (memoEntry && memoEntry.appearance === appearance) {
      const cached = memoEntry.bullets[distClamped];
      if (cached !== undefined) return cached;
    } else {
      memoEntry = { appearance, bullets: new Array<string | undefined>(6) };
      shimmerBulletCache.set(themeToken, memoEntry);
    }
  }

  const alpha = BULLET_ALPHA[distClamped]!;
  const inv = 1 - alpha;
  const baseRgb = rgbOfToken(theme, "text", DEFAULT_TEXT_RGB);
  const highlightRgb = canvasBgRgb(theme);
  const r = Math.floor(highlightRgb[0] * alpha + baseRgb[0] * inv);
  const g = Math.floor(highlightRgb[1] * alpha + baseRgb[1] * inv);
  const b = Math.floor(highlightRgb[2] * alpha + baseRgb[2] * inv);
  const painted = theme.bold(`\x1b[38;2;${r};${g};${b}m•${ANSI_FOREGROUND_RESET}`);
  if (memoEntry) {
    memoEntry.bullets[distClamped] = painted;
  }
  return painted;
}

/**
 * Codex CLI v0.172.0 whole-grapheme summary_shimmer (summary_shimmer.rs:26-66):
 * 600ms delay, then a 1.0s brightness sweep every 4.0s.
 */
export function summaryShimmer(
  text: string,
  elapsedMs: number,
  theme: Theme,
  reducedMotion = isReducedMotion(),
  noColor = isNoColor(),
): string {
  if (!text) return "";
  if (reducedMotion) {
    return theme.fg("text", text);
  }
  if (noColor || colorModeOf(theme) !== "truecolor") {
    return theme.fg("dim", text);
  }
  const ascii = isPrintableAscii(text);
  if (!ascii && containsRtlOrArabicNumber(text)) {
    return theme.fg("dim", text);
  }

  const fgRgb = rgbOfToken(theme, "text", DEFAULT_TEXT_RGB);
  const bgRgb = canvasBgRgb(theme);
  const fgR = fgRgb[0];
  const fgG = fgRgb[1];
  const fgB = fgRgb[2];
  const bgR = bgRgb[0];
  const bgG = bgRgb[1];
  const bgB = bgRgb[2];

  const afterDelay = Math.max(0, elapsedMs - SUMMARY_SHIMMER_DELAY_MS);
  const sweepSec = Math.min((afterDelay % SUMMARY_SHIMMER_INTERVAL_MS) / 1000, SUMMARY_SHIMMER_SWEEP_MS / 1000);
  const isStaticPhase = sweepSec === 0 || sweepSec === 1;
  let staticKey: string | undefined;
  if (isStaticPhase) {
    staticKey = `${sweepSec}\0${fgR},${fgG},${fgB}\0${bgR},${bgG},${bgB}\0${text}`;
    const cached = staticSummaryShimmerCache.get(staticKey);
    if (cached !== undefined) return cached;
  }

  const width = ascii ? text.length : visibleWidth(text);
  const halfWidth = Math.max(width * 0.1, 3.0);
  const position = (sweepSec / (SUMMARY_SHIMMER_SWEEP_MS / 1000)) * (width + 2 * halfWidth) - halfWidth;

  let out = "";
  if (ascii) {
    for (let i = 0; i < width; i++) {
      const center = i + 0.5;
      const distance = Math.min(Math.abs(center - position) / halfWidth, 1.0);
      const intensity = 0.5 * (1.0 + Math.cos(Math.PI * distance));
      const alpha = 0.5 + 0.5 * intensity;
      const inv = 1 - alpha;
      const r = Math.floor(fgR * alpha + bgR * inv);
      const g = Math.floor(fgG * alpha + bgG * inv);
      const b = Math.floor(fgB * alpha + bgB * inv);
      out += `\x1b[38;2;${r};${g};${b}m${text[i]!}${ANSI_FOREGROUND_RESET}`;
    }
  } else {
    let column = 0;
    for (const { segment } of getGraphemeSegmenter().segment(text)) {
      const gw = visibleWidth(segment);
      const center = column + gw / 2;
      column += gw;
      const distance = Math.min(Math.abs(center - position) / halfWidth, 1.0);
      const intensity = 0.5 * (1.0 + Math.cos(Math.PI * distance));
      const alpha = 0.5 + 0.5 * intensity;
      const inv = 1 - alpha;
      const r = Math.floor(fgR * alpha + bgR * inv);
      const g = Math.floor(fgG * alpha + bgG * inv);
      const b = Math.floor(fgB * alpha + bgB * inv);
      out += `\x1b[38;2;${r};${g};${b}m${segment}${ANSI_FOREGROUND_RESET}`;
    }
  }

  if (staticKey !== undefined) {
    if (staticSummaryShimmerCache.size >= MAX_STATIC_SHIMMER_CACHE) {
      staticSummaryShimmerCache.clear();
    }
    staticSummaryShimmerCache.set(staticKey, out);
  }
  return out;
}

/** Exact diff background ANSI honoring 256-color Codex defaults (22 / 52) on codex-pi. */
export function diffBgAnsi(theme: Theme, kind: "added" | "removed", noColor = isNoColor()): string {
  if (noColor) return "";
  if (colorModeOf(theme) === "256color" && theme.name === "codex-pi") {
    if (theme.appearance === "light") {
      return kind === "added"
        ? (diffBg256LightAdded ??= backgroundAnsi(indexedColor(194), "256color"))
        : (diffBg256LightRemoved ??= backgroundAnsi(indexedColor(224), "256color"));
    }
    return kind === "added"
      ? (diffBg256DarkAdded ??= backgroundAnsi(indexedColor(22), "256color"))
      : (diffBg256DarkRemoved ??= backgroundAnsi(indexedColor(52), "256color"));
  }
  return theme.getBgAnsi(kind === "added" ? "toolSuccessBg" : "toolErrorBg");
}

/** Unified Codex v0.172.0 bullet / patch-failure markers. */
export function codexToolMarker(
  theme: Theme,
  status: ToolStatus,
  kind: "bash" | "explore" | "mutation" = "bash",
): string {
  if (status === "pending" || status === "running") {
    return theme.fg("accent", "•");
  }
  if (status === "completed") {
    if (kind === "bash") return theme.bold(theme.fg("success", "•"));
    return theme.fg("dim", "•");
  }
  if (kind === "mutation") {
    const color = status === "interrupted" || status === "timed_out" ? "warning" : "thinkingHigh";
    return theme.bold(theme.fg(color, "✘"));
  }
  if (status === "interrupted" || status === "timed_out") {
    return theme.bold(theme.fg("warning", "•"));
  }
  return theme.bold(theme.fg("error", "•"));
}
