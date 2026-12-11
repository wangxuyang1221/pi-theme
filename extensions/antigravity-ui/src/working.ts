import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { measureVisibleWidth, normalizeWidth } from "../../../shared/ui/layout.js";
import { getThemeMemoToken } from "../../../shared/ui/theme-fingerprint.js";
import { WORKING_FRAME_MS, WorkingActivity } from "../../../shared/ui/working-activity.js";
import { elapsedLabel } from "../../../shared/ui/working-session.js";
import { renderKeyHint } from "./hints.js";
import {
  AG_PRISM,
  ELLIPSIS_OPT,
  agPaint,
  colorModeOf,
  fitTextNoColor,
  formatTokens,
  isNoColor,
  isReducedMotion,
  rgbFg,
  type AgPainter,
  type ColorMode,
} from "./palette.js";

export { WORKING_FRAME_MS, WorkingActivity };

const RUNNING_LIGHT_PERIOD = 19;
const RUNNING_LIGHT_CACHE_LIMIT = 256;
const runningLightCache = new Map<number, string>();

function workingLiveThemeKey(theme: Theme, colorMode: ColorMode): string {
  return `${colorMode}\0${theme.fg("dim", "x")}\0${theme.fg("text", "x")}\0${theme.fg("muted", "x")}\0${theme.fg("accent", "x")}\0${theme.bold("x")}`;
}

export function workingFrameKey(elapsed: number, streamTokens: number): string {
  const safeElapsed = Math.max(0, elapsed);
  const sec = Math.floor(safeElapsed / 1000);
  const tok = streamTokens > 0 ? formatTokens(streamTokens) : "";
  if (isReducedMotion()) return `r:${sec}:${tok}`;
  const step = Math.floor(safeElapsed / WORKING_FRAME_MS) % RUNNING_LIGHT_PERIOD;
  return `${step}:${sec}:${tok}`;
}

function renderRunningLightByStep(
  step: number,
  trackLength: number,
  colorMode: ColorMode,
  noColor: boolean,
): string {
  const modeBits = noColor ? 2 : colorMode === "256color" ? 1 : 0;
  const cacheKey = (trackLength << 7) | (step << 2) | modeBits;
  const cached = runningLightCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const lead = Math.floor((step * trackLength) / 12);
  let out = "";
  if (noColor) {
    for (let i = 0; i < trackLength; i++) {
      const dist = lead - i;
      out += dist >= 0 && dist <= 2 ? "━" : "─";
    }
  } else {
    for (let i = 0; i < trackLength; i++) {
      const dist = lead - i;
      if (dist === 0) out += rgbFg(AG_PRISM.lightHead, "━", colorMode, false);
      else if (dist === 1) out += rgbFg(AG_PRISM.googleBlue, "━", colorMode, false);
      else if (dist === 2) out += rgbFg(AG_PRISM.deepTail, "━", colorMode, false);
      else out += rgbFg(AG_PRISM.track, "━", colorMode, false);
    }
  }

  if (runningLightCache.size >= RUNNING_LIGHT_CACHE_LIMIT) {
    runningLightCache.clear();
  }
  runningLightCache.set(cacheKey, out);
  return out;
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
  return renderRunningLightByStep(step, trackLength, paint.colorMode, paint.noColor);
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

  let reducedPrefix: string | undefined;
  const build = (trackLen: number, includeTok: boolean, includeRate: boolean, interruptStr: string): string => {
    let prefix: string;
    if (reduced) {
      reducedPrefix ??= ` ${renderRunningLight(paint, elapsed, 0, true)} `;
      prefix = reducedPrefix;
    } else if (trackLen > 0) {
      prefix = ` ${renderRunningLight(paint, elapsed, trackLen, false)}  `;
    } else {
      prefix = " ";
    }
    let body = `${workingWord}${sep}${timePart}`;
    if (includeTok && tokPart) body += `${sep}${tokPart}`;
    if (includeRate && ratePart) body += `${sep}${ratePart}`;
    if (interruptStr) body += `${sep}${interruptStr}`;
    return `${prefix}${body}`;
  };

  const baseTrack = width >= 80 ? 12 : width >= 40 ? 6 : 0;

  // Candidate 0 (richest): fits at standard terminal widths >= 80.
  const c0 = build(baseTrack, true, true, fullInterrupt);
  if (measureVisibleWidth(c0) <= width) return c0;

  // Candidate 1: drop rate.
  if (ratePart) {
    const c1 = build(baseTrack, true, false, fullInterrupt);
    if (measureVisibleWidth(c1) <= width) return c1;
  }

  // Candidate 2: drop token count.
  if (tokPart) {
    const c2 = build(baseTrack, false, false, fullInterrupt);
    if (measureVisibleWidth(c2) <= width) return c2;
  }

  // Candidate 3: shrink track from 12 to 6.
  const shortTrack = baseTrack > 6 ? 6 : baseTrack;
  if (!reduced && shortTrack !== baseTrack) {
    const c3 = build(shortTrack, false, false, fullInterrupt);
    if (measureVisibleWidth(c3) <= width) return c3;
  }

  // Candidate 4: shorten interrupt hint to key only.
  const shortInterrupt = interruptKey ? paint.bold(paint.fg("accent", interruptKey)) : "";
  if (shortInterrupt !== fullInterrupt) {
    const c4 = build(shortTrack, false, false, shortInterrupt);
    if (measureVisibleWidth(c4) <= width) return c4;
  }

  // Candidate 5: drop running light track.
  if (!reduced && shortTrack > 0) {
    const c5 = build(0, false, false, shortInterrupt);
    if (measureVisibleWidth(c5) <= width) return c5;
  }

  // Candidate 6: minimal ` Working <time>`.
  const minimal = ` ${workingWord} ${timePart}`;
  if (measureVisibleWidth(minimal) <= width) return minimal;
  return fitTextNoColor(minimal, width, paint.noColor, ELLIPSIS_OPT);
}

interface CachedWorkingFrame {
  readonly width: number;
  readonly sec: number;
  readonly step: number;
  readonly tokStr: string;
  readonly rate: string | undefined;
  readonly interruptKey: string;
  readonly noColor: boolean;
  readonly reduced: boolean;
  readonly colorMode: ColorMode;
  readonly themeToken: object | null | undefined;
  readonly liveThemeKey: string;
  readonly lines: string[];
}

interface CachedWorkingSuffix {
  readonly width: number;
  readonly sec: number;
  readonly tokStr: string;
  readonly rate: string | undefined;
  readonly interruptKey: string;
  readonly noColor: boolean;
  readonly colorMode: ColorMode;
  readonly themeToken: object | null | undefined;
  readonly liveThemeKey: string;
  readonly baseTrack: number;
  readonly body: string;
  readonly fitsCandidate0: boolean;
}

export class Working implements Component {
  private cached?: CachedWorkingFrame;
  private cachedSuffix?: CachedWorkingSuffix;

  constructor(
    private readonly activity: WorkingActivity,
    private readonly getTheme: () => Theme,
    private readonly getInterruptKey: () => string = () => "",
  ) {}

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (!this.activity.active || safeWidth === 0) return [];

    const elapsed = Math.max(0, this.activity.elapsed());
    const sec = Math.floor(elapsed / 1000);
    const reduced = isReducedMotion();
    const step = reduced ? -1 : Math.floor(elapsed / WORKING_FRAME_MS) % RUNNING_LIGHT_PERIOD;
    const streamTokens = this.activity.estimatedStreamTokens();
    const tokStr = streamTokens > 0 ? formatTokens(streamTokens) : "";
    const rate = this.activity.label();
    const interruptKey = this.getInterruptKey();
    const theme = this.getTheme();
    const noColor = isNoColor();
    const themeToken = noColor ? null : getThemeMemoToken(theme);
    const prev = this.cached;
    const colorMode: ColorMode = noColor
      ? "truecolor"
      : (themeToken !== undefined && prev !== undefined && prev.themeToken === themeToken
        ? prev.colorMode
        : colorModeOf(theme));
    const liveThemeKey = themeToken === undefined ? workingLiveThemeKey(theme, colorMode) : "";

    if (
      prev !== undefined
      && prev.width === safeWidth
      && prev.sec === sec
      && prev.step === step
      && prev.tokStr === tokStr
      && prev.rate === rate
      && prev.interruptKey === interruptKey
      && prev.noColor === noColor
      && prev.reduced === reduced
      && prev.themeToken === themeToken
      && (themeToken !== undefined || (prev.colorMode === colorMode && prev.liveThemeKey === liveThemeKey))
    ) {
      return prev.lines;
    }

    // Fast path for animated ticks where only `step` changed and Candidate 0 fits:
    // reuse the invariant styled suffix and swap in the cached running light string.
    const baseTrack = safeWidth >= 80 ? 12 : safeWidth >= 40 ? 6 : 0;
    let lines: string[] | undefined;
    if (!reduced && baseTrack > 0) {
      let suffix = this.cachedSuffix;
      if (
        suffix === undefined
        || suffix.width !== safeWidth
        || suffix.sec !== sec
        || suffix.tokStr !== tokStr
        || suffix.rate !== rate
        || suffix.interruptKey !== interruptKey
        || suffix.noColor !== noColor
        || suffix.themeToken !== themeToken
        || (themeToken === undefined && (suffix.colorMode !== colorMode || suffix.liveThemeKey !== liveThemeKey))
      ) {
        const paint = agPaint(theme);
        const sep = paint.fg("dim", " · ");
        const workingWord = paint.bold(paint.fg("text", "Working"));
        const timePart = paint.fg("muted", elapsedLabel(elapsed));
        const tokPart = tokStr ? paint.fg("muted", `↓ ${tokStr} tokens`) : "";
        const rateText = numericRateOrEmpty(rate);
        const ratePart = rateText ? paint.fg("muted", rateText) : "";
        const fullInterrupt = interruptKey ? renderKeyHint(paint, interruptKey, "Interrupt") : "";
        let body = `${workingWord}${sep}${timePart}`;
        if (tokPart) body += `${sep}${tokPart}`;
        if (ratePart) body += `${sep}${ratePart}`;
        if (fullInterrupt) body += `${sep}${fullInterrupt}`;
        const fitsCandidate0 = 1 + baseTrack + 2 + measureVisibleWidth(body) <= safeWidth;
        suffix = {
          width: safeWidth,
          sec,
          tokStr,
          rate,
          interruptKey,
          noColor,
          colorMode,
          themeToken,
          liveThemeKey,
          baseTrack,
          body,
          fitsCandidate0,
        };
        this.cachedSuffix = suffix;
      }
      if (suffix.fitsCandidate0) {
        const light = renderRunningLightByStep(step, suffix.baseTrack, suffix.colorMode, noColor);
        lines = [` ${light}  ${suffix.body}`];
      }
    }

    if (lines === undefined) {
      lines = [
        renderAntigravityWorkingLine({
          width: safeWidth,
          elapsed,
          streamTokens,
          rate,
          interruptKey,
          theme,
        }),
      ];
    }

    this.cached = {
      width: safeWidth,
      sec,
      step,
      tokStr,
      rate,
      interruptKey,
      noColor,
      reduced,
      colorMode,
      themeToken,
      liveThemeKey,
      lines,
    };
    return lines;
  }

  invalidate(): void {
    this.cached = undefined;
    this.cachedSuffix = undefined;
  }
}
