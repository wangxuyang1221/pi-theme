import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  backgroundAnsi,
  colorToRgb,
  foregroundAnsi,
  indexedColor,
  rgbColor,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { ToolStatus } from "../../../shared/ui/tool-status.js";

export type RgbTuple = readonly [number, number, number];

const ANSI_FOREGROUND_RESET = "\x1b[39m";
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const RTL_OR_ARABIC_NUM_RE = /[\u0590-\u08FF\u200F\u202B\u202E\u2067\uFB1D-\uFDFF\uFE70-\uFEFF\u0660-\u0669\u06F0-\u06F9]/u;

// Codex CLI v0.172.0 reference canvas when terminal background is unknown.
const DARK_CANVAS_RGB: RgbTuple = [24, 24, 27];
const LIGHT_CANVAS_RGB: RgbTuple = [255, 255, 255];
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

const PROCESS_START_MS = Date.now();

export function processElapsedMs(nowMs = Date.now()): number {
  return Math.max(0, nowMs - PROCESS_START_MS);
}

export function isNoColor(): boolean {
  return Boolean(process.env.NO_COLOR && process.env.NO_COLOR.length > 0);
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

export function composerSurfaceBgAnsi(theme: Theme): string {
  if (isNoColor()) return "";
  const bg = canvasBgRgb(theme);
  const top: RgbTuple = isLightRgb(bg) ? [0, 0, 0] : [255, 255, 255];
  const alpha = isLightRgb(bg) ? 0.04 : 0.12;
  const [r, g, b] = blendRgb(top, bg, alpha);
  return backgroundAnsi(rgbColor(r, g, b), colorModeOf(theme));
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

export function paintSoftenedToken(theme: Theme, token: ThemeColor, text: string): string {
  if (!text) return "";
  if (isNoColor()) return theme.fg(token, text);
  const rgb = rgbOfToken(theme, token, STATUS_LINE_FALLBACK_RGB[token] ?? [228, 228, 231]);
  const [r, g, b] = softenStatusLineRgb(rgb);
  return `${foregroundAnsi(rgbColor(r, g, b), colorModeOf(theme))}${text}${ANSI_FOREGROUND_RESET}`;
}

/** Codex CLI v0.172.0 Max effort foreground tint (effort_ignition.rs:105-120). */
export function paintMaxEffortFg(theme: Theme, text: string): string {
  if (isNoColor()) return text;
  if (theme.appearance === "light") {
    const [r, g, b] = LIGHT_MAX_EFFORT_RGB;
    return `${foregroundAnsi(rgbColor(r, g, b), colorModeOf(theme))}${text}${ANSI_FOREGROUND_RESET}`;
  }
  return theme.fg("thinkingMax", text);
}

/** Codex CLI v0.172.0 Max effort prompt glyph color (effort_ignition.rs:105-120). */
export function paintMaxEffortPrompt(theme: Theme, glyph = "›"): string {
  return theme.bold(paintMaxEffortFg(theme, glyph));
}

export function containsRtlOrArabicNumber(text: string): boolean {
  return RTL_OR_ARABIC_NUM_RE.test(text);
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
): string | null {
  if (reducedMotion) {
    return hiddenForReduced ? null : theme.fg("dim", "•");
  }
  if (isNoColor()) {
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
  const t = dist <= 5 ? 0.5 * (1 + Math.cos(Math.PI * (dist / 5))) : 0;
  const baseRgb = rgbOfToken(theme, "text", [228, 228, 231]);
  const highlightRgb = canvasBgRgb(theme);
  const [r, g, b] = blendRgb(highlightRgb, baseRgb, t * 0.9);
  return theme.bold(`\x1b[38;2;${r};${g};${b}m•${ANSI_FOREGROUND_RESET}`);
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
): string {
  if (!text) return "";
  if (reducedMotion) {
    return theme.fg("text", text);
  }
  if (isNoColor() || colorModeOf(theme) !== "truecolor" || containsRtlOrArabicNumber(text)) {
    return theme.fg("dim", text);
  }
  const fgRgb = rgbOfToken(theme, "text", [228, 228, 231]);
  const bgRgb = canvasBgRgb(theme);
  const width = visibleWidth(text);
  const halfWidth = Math.max(width * 0.1, 3.0);
  const afterDelay = Math.max(0, elapsedMs - SUMMARY_SHIMMER_DELAY_MS);
  const sweepSec = Math.min((afterDelay % SUMMARY_SHIMMER_INTERVAL_MS) / 1000, SUMMARY_SHIMMER_SWEEP_MS / 1000);
  const position = (sweepSec / (SUMMARY_SHIMMER_SWEEP_MS / 1000)) * (width + 2 * halfWidth) - halfWidth;

  let column = 0;
  let out = "";
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
    const gw = visibleWidth(segment);
    const center = column + gw / 2;
    column += gw;
    const distance = Math.min(Math.abs(center - position) / halfWidth, 1.0);
    const intensity = 0.5 * (1.0 + Math.cos(Math.PI * distance));
    const alpha = 0.5 + 0.5 * intensity;
    const [r, g, b] = blendRgb(fgRgb, bgRgb, alpha);
    out += `\x1b[38;2;${r};${g};${b}m${segment}${ANSI_FOREGROUND_RESET}`;
  }
  return out;
}

/** Exact diff background ANSI honoring 256-color Codex defaults (22 / 52) on codex-pi. */
export function diffBgAnsi(theme: Theme, kind: "added" | "removed"): string {
  if (isNoColor()) return "";
  if (colorModeOf(theme) === "256color" && theme.name === "codex-pi") {
    const idx = theme.appearance === "light"
      ? (kind === "added" ? 194 : 224)
      : (kind === "added" ? 22 : 52);
    return backgroundAnsi(indexedColor(idx), "256color");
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
