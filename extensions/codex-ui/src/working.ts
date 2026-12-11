import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { fitToWidth, normalizeWidth } from "../../../shared/ui/layout.js";
import { canMemoizeTheme } from "../../../shared/ui/theme-fingerprint.js";
import { WORKING_FRAME_MS, WorkingActivity } from "../../../shared/ui/working-activity.js";
import { elapsedLabel } from "../../../shared/ui/working-session.js";
import {
  BULLET_BLINK_MS,
  BULLET_SHIMMER_PERIOD_MS,
  BULLET_SHIMMER_STEPS,
  SUMMARY_SHIMMER_DELAY_MS,
  SUMMARY_SHIMMER_INTERVAL_MS,
  SUMMARY_SHIMMER_SWEEP_MS,
  colorModeOf,
  isNoColor,
  isReducedMotion,
  rgbOfToken,
  shimmerBullet,
  summaryShimmer,
} from "./codex-palette.js";

export { WORKING_FRAME_MS, WorkingActivity };

export const CODEX_WORKING_FRAME_MS = 40;
const HEADER_TEXT = "Working";
const DEFAULT_TEXT_RGB = [228, 228, 231] as const;

// shimmerBullet's truecolor highlight is zero once the bullet is >= 5 steps from the sweep center.
const BULLET_HIGHLIGHT_RADIUS = 5;
const BULLET_SWEEP_CENTER = 10;

interface CachedWorkingFrame {
  width: number;
  theme: Theme;
  themeColors: unknown;
  themeKey: string | undefined;
  appearance: unknown;
  colorMode: "truecolor" | "256color";
  noColor: boolean;
  reduced: boolean;
  interruptKey: string;
  seconds: number;
  bulletBucket: number;
  shimmerKey: number;
  lines: string[];
}

function workingThemeKey(theme: Theme, colorMode: "truecolor" | "256color"): string {
  const rgb = rgbOfToken(theme, "text", DEFAULT_TEXT_RGB);
  return `${colorMode}\0${theme.appearance ?? ""}\0${rgb[0]},${rgb[1]},${rgb[2]}\0${theme.fg("dim", "x")}\0${theme.fg("muted", "x")}\0${theme.fg("text", "x")}\0${theme.bold("x")}`;
}

/**
 * Discrete visual state key `${bullet}:${blink}:${shimmerStep}:${seconds}`: equal keys render identical frames.
 * Collapses bullet phases that share a truecolor pixel while preserving blink and summary-sweep state.
 */
export function workingFrameKey(elapsed: number): string {
  const safeElapsed = Math.max(0, elapsed);
  const reduced = isReducedMotion();
  const seconds = Math.floor(safeElapsed / 1000);
  if (reduced) return `r:${seconds}`;
  const blinkBit = Math.floor(safeElapsed / BULLET_BLINK_MS) % 2;
  // NO_COLOR paints only the blinking glyph next to a static summary.
  if (isNoColor()) return `0:${blinkBit}:-1:${seconds}`;
  const bulletStep = Math.floor(((safeElapsed % BULLET_SHIMMER_PERIOD_MS) / BULLET_SHIMMER_PERIOD_MS) * BULLET_SHIMMER_STEPS);
  const bulletPart = Math.min(Math.abs(BULLET_SWEEP_CENTER - bulletStep), BULLET_HIGHLIGHT_RADIUS);
  const afterDelay = safeElapsed - SUMMARY_SHIMMER_DELAY_MS;
  const cycleMs = afterDelay >= 0 ? afterDelay % SUMMARY_SHIMMER_INTERVAL_MS : -1;
  const shimmerStep = cycleMs >= 0 && cycleMs < SUMMARY_SHIMMER_SWEEP_MS
    ? Math.floor(cycleMs / CODEX_WORKING_FRAME_MS)
    : -1;
  return `${bulletPart}:${blinkBit}:${shimmerStep}:${seconds}`;
}

export class Working implements Component {
  private cached: CachedWorkingFrame | undefined;

  constructor(
    private readonly activity: WorkingActivity,
    private readonly getTheme: () => Theme,
    private readonly getInterruptKey: () => string = () => "",
  ) {}

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (!this.activity.active || safeWidth === 0) return [];
    const elapsed = this.activity.elapsed();
    const theme = this.getTheme();
    const reduced = isReducedMotion();
    const noColor = isNoColor();
    const colorMode = colorModeOf(theme);
    const interruptKey = this.getInterruptKey();
    const seconds = Math.floor(Math.max(0, elapsed) / 1000);

    let bulletBucket: number;
    let shimmerKey: number;
    if (reduced) {
      bulletBucket = -1;
      shimmerKey = -3;
    } else if (noColor || colorMode !== "truecolor") {
      bulletBucket = Math.floor(elapsed / BULLET_BLINK_MS) % 2;
      shimmerKey = -3;
    } else {
      const bulletStep = Math.floor(((elapsed % BULLET_SHIMMER_PERIOD_MS) / BULLET_SHIMMER_PERIOD_MS) * BULLET_SHIMMER_STEPS);
      const dist = Math.abs(BULLET_SWEEP_CENTER - bulletStep);
      bulletBucket = dist <= BULLET_HIGHLIGHT_RADIUS ? dist : BULLET_HIGHLIGHT_RADIUS;
      const afterDelay = Math.max(0, elapsed - SUMMARY_SHIMMER_DELAY_MS);
      const cycleMs = afterDelay % SUMMARY_SHIMMER_INTERVAL_MS;
      // Outside the 1.0s active sweep window, sweepSec is clamped at 0 or 1.0; inside it, key on exact cycleMs.
      shimmerKey = cycleMs >= SUMMARY_SHIMMER_SWEEP_MS ? -1 : cycleMs;
    }

    const memoizable = canMemoizeTheme(theme);
    const themeColors = memoizable ? theme.colors : undefined;
    const appearance = theme.appearance;
    const themeKey = memoizable ? undefined : workingThemeKey(theme, colorMode);

    const cached = this.cached;
    if (
      cached !== undefined
      && cached.width === safeWidth
      && cached.noColor === noColor
      && cached.reduced === reduced
      && cached.colorMode === colorMode
      && cached.interruptKey === interruptKey
      && cached.seconds === seconds
      && cached.bulletBucket === bulletBucket
      && cached.shimmerKey === shimmerKey
      && (memoizable
        ? cached.themeKey === undefined && cached.theme === theme && cached.themeColors === themeColors && cached.appearance === appearance
        : cached.themeKey === themeKey)
    ) {
      return cached.lines;
    }

    const bullet = shimmerBullet(elapsed, theme, reduced, true);
    const label = summaryShimmer(HEADER_TEXT, elapsed, theme, reduced);
    const elapsedText = elapsedLabel(elapsed);
    const timing = interruptKey
      ? theme.fg("dim", `(${elapsedText} • `) + theme.fg("muted", interruptKey) + theme.fg("dim", " to interrupt)")
      : theme.fg("dim", `(${elapsedText})`);
    const prefix = bullet !== null ? `${bullet} ` : "";
    const line = `${prefix}${label} ${timing}`;
    const lines = [fitToWidth(line, safeWidth, { ellipsis: "…" })];
    this.cached = {
      width: safeWidth,
      theme,
      themeColors,
      themeKey,
      appearance,
      colorMode,
      noColor,
      reduced,
      interruptKey,
      seconds,
      bulletBucket,
      shimmerKey,
      lines,
    };
    return lines;
  }

  invalidate(): void {
    this.cached = undefined;
  }
}
