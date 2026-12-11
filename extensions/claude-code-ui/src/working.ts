import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { normalizeWidth } from "../../../shared/ui/layout.js";
import { WORKING_FRAME_MS, WorkingActivity } from "../../../shared/ui/working-activity.js";
import {
  claudeWorkingFrameKey,
  renderClaudeWorking,
  type ClaudeWorkingDetailCache,
} from "./claude-components.js";
import { createThemeKeyMemo } from "./claude-palette.js";
export { WORKING_FRAME_MS, WorkingActivity };

const workingThemeKey = createThemeKeyMemo("cw", (theme) => (
  `${theme.getColorMode()}\0${theme.fg("accent", "x")}\0${theme.fg("muted", "x")}\0${theme.fg("dim", "x")}`
));

export function workingFrameKey(elapsed: number, streamTokens: number): string {
  return claudeWorkingFrameKey(elapsed, WORKING_FRAME_MS, streamTokens);
}

interface CachedWorkingFrame {
  width: number;
  tick: number;
  seconds: number;
  tokens: number;
  verbIndex: number;
  interruptKey: string;
  theme: Theme;
  themeKey: string;
  line: string;
}

export class Working implements Component {
  private cached: CachedWorkingFrame | undefined;
  private detailCache: ClaudeWorkingDetailCache | undefined;

  constructor(
    private readonly activity: WorkingActivity,
    private readonly getTheme: () => Theme,
    private readonly getInterruptKey: () => string = () => "",
  ) {}

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (!this.activity.active || safeWidth === 0) return [];
    const elapsed = this.activity.elapsed();
    const tick = Math.floor(elapsed / WORKING_FRAME_MS);
    const seconds = Math.floor(Math.max(0, elapsed) / 1000);
    const tokens = this.activity.estimatedStreamTokens();
    const verbIndex = Math.max(0, this.activity.turnCount - 1);
    const interruptKey = this.getInterruptKey();
    const theme = this.getTheme();
    const themeKey = workingThemeKey(theme);
    const cached = this.cached;
    if (
      cached !== undefined
      && cached.width === safeWidth
      && cached.tick === tick
      && cached.seconds === seconds
      && cached.tokens === tokens
      && cached.verbIndex === verbIndex
      && cached.interruptKey === interruptKey
      && cached.theme === theme
      && cached.themeKey === themeKey
    ) {
      return [cached.line];
    }

    const detailCache = (this.detailCache ??= {
      width: -1,
      seconds: -1,
      tokens: -1,
      interruptKey: "",
      theme,
      themeKey: "",
      detail: "",
      detailWidth: 0,
    });
    const lines = renderClaudeWorking(
      elapsed,
      tokens,
      verbIndex,
      WORKING_FRAME_MS,
      theme,
      safeWidth,
      interruptKey,
      detailCache,
      themeKey,
    );
    const line = lines[0];
    if (line !== undefined) {
      this.cached = {
        width: safeWidth,
        tick,
        seconds,
        tokens,
        verbIndex,
        interruptKey,
        theme,
        themeKey,
        line,
      };
      return [line];
    }
    this.cached = undefined;
    return lines;
  }

  invalidate(): void {
    this.cached = undefined;
    this.detailCache = undefined;
  }
}
