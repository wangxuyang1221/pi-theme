import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type Component } from "@earendil-works/pi-tui";
import { normalizeWidth } from "../../../shared/ui/layout.js";
import { WORKING_FRAME_MS, WorkingActivity } from "../../../shared/ui/working-activity.js";
import { elapsedLabel } from "../../../shared/ui/working-session.js";
import { renderKeyHint } from "./hints.js";
import { AG_PRISM, agPaint, fitText, formatTokens, isReducedMotion, type AgPainter } from "./palette.js";

export { WORKING_FRAME_MS, WorkingActivity };

const RUNNING_LIGHT_PERIOD = 19;

export function workingFrameKey(elapsed: number, streamTokens: number): string {
  const safeElapsed = Math.max(0, elapsed);
  const sec = Math.floor(safeElapsed / 1000);
  const tok = streamTokens > 0 ? formatTokens(streamTokens) : "";
  if (isReducedMotion()) return `r:${sec}:${tok}`;
  const step = Math.floor(safeElapsed / WORKING_FRAME_MS) % RUNNING_LIGHT_PERIOD;
  return `${step}:${sec}:${tok}`;
}

export function renderRunningLight(
  paint: AgPainter,
  elapsed: number,
  trackLength: number,
  reduced: boolean,
): string {
  if (reduced) return paint.bold(paint.fg("accent", "▴"));
  if (trackLength <= 0) return "";

  const step = Math.floor(Math.max(0, elapsed) / WORKING_FRAME_MS) % RUNNING_LIGHT_PERIOD;
  const lead = Math.floor((step * trackLength) / 12);

  if (paint.noColor) {
    let out = "";
    for (let i = 0; i < trackLength; i++) {
      const dist = lead - i;
      out += dist >= 0 && dist <= 2 ? "━" : "─";
    }
    return out;
  }

  let out = "";
  for (let i = 0; i < trackLength; i++) {
    const dist = lead - i;
    if (dist === 0) out += paint.rgb(AG_PRISM.lightHead, "━");
    else if (dist === 1) out += paint.rgb(AG_PRISM.googleBlue, "━");
    else if (dist === 2) out += paint.rgb(AG_PRISM.deepTail, "━");
    else out += paint.rgb(AG_PRISM.track, "━");
  }
  return out;
}

function numericRateOrEmpty(rate: string | undefined): string {
  if (!rate) return "";
  return /\d/.test(rate) && rate.includes("t/s") ? rate.trim() : "";
}

export function renderAntigravityWorkingLine(options: {
  readonly width: number;
  readonly elapsed: number;
  readonly streamTokens: number;
  readonly rate?: string;
  readonly interruptKey: string;
  readonly theme: Theme;
}): string {
  const { width, elapsed, streamTokens, interruptKey, theme } = options;
  const paint = agPaint(theme);
  const reduced = isReducedMotion();
  const sep = paint.fg("dim", " · ");
  const workingWord = paint.bold(paint.fg("text", "Working"));
  const timePart = paint.fg("muted", elapsedLabel(elapsed));
  const tokPart = streamTokens > 0 ? paint.fg("muted", `↓ ${formatTokens(streamTokens)} tokens`) : "";
  const rateText = numericRateOrEmpty(options.rate);
  const ratePart = rateText ? paint.fg("muted", rateText) : "";
  const fullInterrupt = interruptKey ? renderKeyHint(paint, interruptKey, "Interrupt") : "";
  const shortInterrupt = interruptKey ? paint.bold(paint.fg("accent", interruptKey)) : "";

  const build = (trackLen: number, includeTok: boolean, includeRate: boolean, interruptStr: string): string => {
    const prefix = reduced
      ? ` ${renderRunningLight(paint, elapsed, 0, true)} `
      : trackLen > 0
        ? ` ${renderRunningLight(paint, elapsed, trackLen, false)}  `
        : " ";
    const parts = [workingWord, timePart];
    if (includeTok && tokPart) parts.push(tokPart);
    if (includeRate && ratePart) parts.push(ratePart);
    if (interruptStr) parts.push(interruptStr);
    return `${prefix}${parts.join(sep)}`;
  };

  const baseTrack = width >= 80 ? 12 : width >= 40 ? 6 : 0;
  const full = build(baseTrack, true, true, fullInterrupt);
  if (visibleWidth(full) <= width) return full;
  const candidates = [
    build(baseTrack, true, false, fullInterrupt),
    build(baseTrack, false, false, fullInterrupt),
    build(Math.min(baseTrack, 6), false, false, fullInterrupt),
    build(Math.min(baseTrack, 6), false, false, shortInterrupt),
    build(0, false, false, shortInterrupt),
    ` ${workingWord} ${timePart}`,
  ];

  for (const candidate of candidates) {
    if (visibleWidth(candidate) <= width) return candidate;
  }
  return fitText(` ${workingWord} ${timePart}`, width, { ellipsis: "…" });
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
    return [
      renderAntigravityWorkingLine({
        width: safeWidth,
        elapsed: this.activity.elapsed(),
        streamTokens: this.activity.estimatedStreamTokens(),
        rate: this.activity.label(),
        interruptKey: this.getInterruptKey(),
        theme: this.getTheme(),
      }),
    ];
  }

  invalidate(): void {}
}
