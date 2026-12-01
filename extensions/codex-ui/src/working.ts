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
  isReducedMotion,
  shimmerBullet,
  summaryShimmer,
} from "./codex-palette.js";

export { WORKING_FRAME_MS, WorkingActivity };

export const CODEX_WORKING_FRAME_MS = 40;
const HEADER_TEXT = "Working";

/** Discrete visual state key covering bullet shimmer/blink, summary shimmer sweep, and whole seconds. */
export function workingFrameKey(elapsed: number): string {
  const safeElapsed = Math.max(0, elapsed);
  const reduced = isReducedMotion();
  const seconds = Math.floor(safeElapsed / 1000);
  if (reduced) return `r:${seconds}`;
  const bulletStep = Math.floor(((safeElapsed % BULLET_SHIMMER_PERIOD_MS) / BULLET_SHIMMER_PERIOD_MS) * BULLET_SHIMMER_STEPS);
  const blinkBit = Math.floor(safeElapsed / BULLET_BLINK_MS) % 2;
  const afterDelay = safeElapsed - SUMMARY_SHIMMER_DELAY_MS;
  const cycleMs = afterDelay >= 0 ? afterDelay % SUMMARY_SHIMMER_INTERVAL_MS : -1;
  const shimmerStep = cycleMs >= 0 && cycleMs < SUMMARY_SHIMMER_SWEEP_MS
    ? Math.floor(cycleMs / CODEX_WORKING_FRAME_MS)
    : -1;
  return `${bulletStep}:${blinkBit}:${shimmerStep}:${seconds}`;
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
