import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { fitToWidth, normalizeWidth } from "../../../shared/ui/layout.js";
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
  shimmerBullet,
  summaryShimmer,
} from "./codex-palette.js";

export { WORKING_FRAME_MS, WorkingActivity };

export const CODEX_WORKING_FRAME_MS = 40;
const HEADER_TEXT = "Working";

// shimmerBullet's truecolor highlight is zero once the bullet is >= 5 steps from the sweep center.
const BULLET_HIGHLIGHT_RADIUS = 5;
const BULLET_SWEEP_CENTER = 10;

type FrameColorMode = "truecolor" | "plain" | "unknown";

function frameColorMode(theme: unknown): FrameColorMode {
  // Mirrors the branch order of shimmerBullet / summaryShimmer: NO_COLOR wins over the theme mode.
  if (isNoColor()) return "plain";
  if (typeof theme !== "object" || theme === null) return "unknown";
  return colorModeOf(theme as Theme) === "truecolor" ? "truecolor" : "plain";
}

/**
 * Discrete visual state key `${bullet}:${blink}:${shimmerStep}:${seconds}`: equal keys render identical frames.
 * With a theme, only the inputs that mode actually paints are kept. Without one, the key stays safe for every
 * mode by collapsing bullet phases that share a truecolor pixel while keeping blink and summary-sweep state.
 */
export function workingFrameKey(elapsed: number): string;
export function workingFrameKey(elapsed: number, theme: Theme): string;
export function workingFrameKey(elapsed: number, theme?: unknown): string {
  const safeElapsed = Math.max(0, elapsed);
  const reduced = isReducedMotion();
  const seconds = Math.floor(safeElapsed / 1000);
  if (reduced) return `r:${seconds}`;
  const mode = frameColorMode(theme);
  const blinkBit = Math.floor(safeElapsed / BULLET_BLINK_MS) % 2;
  // 256-color and NO_COLOR paint only the blinking glyph next to a static dim summary.
  if (mode === "plain") return `0:${blinkBit}:-1:${seconds}`;
  const bulletStep = Math.floor(((safeElapsed % BULLET_SHIMMER_PERIOD_MS) / BULLET_SHIMMER_PERIOD_MS) * BULLET_SHIMMER_STEPS);
  const bulletPart = Math.min(Math.abs(BULLET_SWEEP_CENTER - bulletStep), BULLET_HIGHLIGHT_RADIUS);
  const blinkPart = mode === "truecolor" ? 0 : blinkBit;
  const afterDelay = safeElapsed - SUMMARY_SHIMMER_DELAY_MS;
  const cycleMs = afterDelay >= 0 ? afterDelay % SUMMARY_SHIMMER_INTERVAL_MS : -1;
  const shimmerStep = cycleMs >= 0 && cycleMs < SUMMARY_SHIMMER_SWEEP_MS
    ? Math.floor(cycleMs / CODEX_WORKING_FRAME_MS)
    : -1;
  return `${bulletPart}:${blinkPart}:${shimmerStep}:${seconds}`;
}

export class Working implements Component {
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
    const bullet = shimmerBullet(elapsed, theme, reduced, true);
    const label = summaryShimmer(HEADER_TEXT, elapsed, theme, reduced);
    const interruptKey = this.getInterruptKey();
    const elapsedText = elapsedLabel(elapsed);
    const timing = interruptKey
      ? theme.fg("dim", `(${elapsedText} • `) + theme.fg("muted", interruptKey) + theme.fg("dim", " to interrupt)")
      : theme.fg("dim", `(${elapsedText})`);
    const prefix = bullet !== null ? `${bullet} ` : "";
    const line = `${prefix}${label} ${timing}`;
    return [fitToWidth(line, safeWidth, { ellipsis: "…" })];
  }

  invalidate(): void {}
}
