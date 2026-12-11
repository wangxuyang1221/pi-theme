import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { sanitizeStatus } from "../../../shared/ui/footer-status.js";
import { bindingText } from "../../../shared/ui/keybinding-hints.js";
import { formatHomePath, measureVisibleWidth, middleEllipsis, normalizeWidth } from "../../../shared/ui/layout.js";
import {
  getSpeedBadgeVariants,
  paintThemedSpeedBadge,
  selectFittingSpeedVariant,
  speedBadgePaintSignature,
  type ActiveServiceTier,
  type SpeedIconStyle,
} from "../../../shared/ui/service-tier.js";
import { getThemeMemoToken } from "../../../shared/ui/theme-fingerprint.js";
import type { FooterOptions } from "../../../shared/ui/ui-options.js";
import { joinFittingHints, type HintPair } from "./hints.js";
import {
  ELLIPSIS_OPT,
  agPaint,
  colorModeOf,
  fitTextNoColor,
  isNoColor,
  spaces,
  type AgPainter,
  type ColorMode,
} from "./palette.js";

const FOOTER_TOKENS: readonly ThemeColor[] = ["text", "muted", "dim", "accent", "mdCode"];

function footerLiveThemeKey(theme: Theme, mode: ColorMode): string {
  const sig = speedBadgePaintSignature(theme);
  let out = `${mode}\0${theme.appearance ?? "dark"}\0${sig}`;
  for (let i = 0; i < FOOTER_TOKENS.length; i++) {
    out += `\0${theme.fg(FOOTER_TOKENS[i]!, "x")}`;
  }
  out += `\0${theme.bold("x")}`;
  return out;
}

export interface RenderAntigravityFooterInput {
  readonly width: number;
  readonly modelId: string;
  readonly cwd: string;
  readonly home?: string;
  readonly branch: string | null;
  readonly bashMode: boolean;
  readonly status: string;
  readonly speed?: { readonly tier: ActiveServiceTier; readonly iconStyle: SpeedIconStyle };
  readonly thinkingKey: string;
  readonly expandKey: string;
  readonly submitKey: string;
  readonly clearKey: string;
  readonly theme: Theme;
}

/**
 * Pure badge-safe footer layout: evaluates discrete full candidates from richest to leanest
 * and picks the first candidate whose total width fits without ever slicing a speed badge.
 */
export function renderAntigravityFooter(input: RenderAntigravityFooterInput): string[] {
  const safeWidth = normalizeWidth(input.width);
  if (safeWidth === 0) return [];

  const paint: AgPainter = agPaint(input.theme);
  const padLeft = safeWidth >= 10 ? " " : "";
  const padRight = safeWidth >= 10 ? 1 : 0;
  const inner = Math.max(1, safeWidth - padLeft.length - padRight);

  const modelText = paint.fg("text", input.modelId);
  const modelW = modelText ? measureVisibleWidth(modelText) : 0;
  const homePath = formatHomePath(input.cwd, input.home);
  const cwdText = paint.fg("muted", middleEllipsis(homePath, 32));
  const branchText = input.branch ? paint.fg("mdCode", `⎇ ${input.branch}`) : "";
  const cwdAndBranch = branchText ? `${cwdText} ${branchText}` : cwdText;
  const cwdAndBranchW = cwdAndBranch ? measureVisibleWidth(cwdAndBranch) : 0;
  const branchW = branchText ? measureVisibleWidth(branchText) : 0;

  const speed = input.speed;
  const badgeVariants = speed ? getSpeedBadgeVariants(speed.tier, speed.iconStyle) : undefined;

  let wideBadge: string | undefined;
  let wideBadgeW = -1;
  let compactBadge: string | undefined;
  let compactBadgeW = -1;
  let narrowBadge: string | undefined;
  let narrowBadgeW = -1;

  const getWideBadge = (): string => {
    if (wideBadge === undefined) {
      wideBadge = speed && badgeVariants
        ? paintThemedSpeedBadge(speed.tier, "wide", input.theme, speed.iconStyle)
        : "";
    }
    return wideBadge;
  };
  const getWideBadgeW = (): number => {
    if (wideBadgeW < 0) {
      const b = getWideBadge();
      wideBadgeW = b ? measureVisibleWidth(b) : 0;
    }
    return wideBadgeW;
  };
  const getCompactBadge = (): string => {
    if (compactBadge === undefined) {
      compactBadge = speed && badgeVariants
        ? paintThemedSpeedBadge(speed.tier, "compact", input.theme, speed.iconStyle)
        : "";
    }
    return compactBadge;
  };
  const getCompactBadgeW = (): number => {
    if (compactBadgeW < 0) {
      const b = getCompactBadge();
      compactBadgeW = b ? measureVisibleWidth(b) : 0;
    }
    return compactBadgeW;
  };
  const getNarrowBadge = (): string => {
    if (narrowBadge === undefined) {
      narrowBadge = speed && badgeVariants
        ? paintThemedSpeedBadge(speed.tier, "narrow", input.theme, speed.iconStyle)
        : "";
    }
    return narrowBadge;
  };
  const getNarrowBadgeW = (): number => {
    if (narrowBadgeW < 0) {
      const b = getNarrowBadge();
      narrowBadgeW = b ? measureVisibleWidth(b) : 0;
    }
    return narrowBadgeW;
  };

  const hintItems: readonly HintPair[] = input.bashMode
    ? [
        { key: input.submitKey || "enter", label: "Run in shell" },
        { key: input.clearKey, label: "Clear" },
      ]
    : [
        { key: input.thinkingKey, label: "Thinking" },
        { key: input.expandKey, label: "Expand" },
      ];
  const fullHints = joinFittingHints(paint, hintItems, inner);
  const fullHintsW = fullHints ? measureVisibleWidth(fullHints) : 0;

  let firstHintOnly: string | undefined;
  let firstHintOnlyW = -1;
  const getFirstHint = (): string => {
    if (firstHintOnly === undefined) {
      firstHintOnly = joinFittingHints(paint, [hintItems[0]!], inner);
    }
    return firstHintOnly;
  };
  const getFirstHintW = (): number => {
    if (firstHintOnlyW < 0) {
      const h = getFirstHint();
      firstHintOnlyW = h ? measureVisibleWidth(h) : 0;
    }
    return firstHintOnlyW;
  };

  const tryRow = (
    p0: string,
    w0: number,
    p1: string,
    w1: number,
    p2: string,
    w2: number,
    right: string,
    rw: number,
  ): string | undefined => {
    let lw = 0;
    let count = 0;
    if (p0) { lw += w0; count++; }
    if (p1) { lw += (count > 0 ? 2 : 0) + w1; count++; }
    if (p2) { lw += (count > 0 ? 2 : 0) + w2; count++; }

    let gap = 0;
    if (rw === 0) {
      if (lw > inner) return undefined;
    } else {
      gap = inner - lw - rw;
      if (gap < 2) return undefined;
    }

    let left = "";
    if (p0) left = p0;
    if (p1) left = left ? `${left}  ${p1}` : p1;
    if (p2) left = left ? `${left}  ${p2}` : p2;

    return rw === 0
      ? `${padLeft}${left}`
      : `${padLeft}${left}${spaces(gap)}${right}`;
  };

  let row: string | undefined;

  // Candidate 0: [modelText, wideBadge, cwdAndBranch] + fullHints
  row = tryRow(modelText, modelW, getWideBadge(), getWideBadgeW(), cwdAndBranch, cwdAndBranchW, fullHints, fullHintsW);

  // Candidate 1: [modelText, compactBadge, cwdAndBranch] + fullHints
  if (row === undefined && speed) {
    row = tryRow(modelText, modelW, getCompactBadge(), getCompactBadgeW(), cwdAndBranch, cwdAndBranchW, fullHints, fullHintsW);
  }

  // Candidate 2: [modelText, compactBadge, cwdAndBranch] + firstHintOnly
  if (row === undefined) {
    const fh = getFirstHint();
    if (fh !== fullHints) {
      row = tryRow(modelText, modelW, getCompactBadge(), getCompactBadgeW(), cwdAndBranch, cwdAndBranchW, fh, getFirstHintW());
    }
  }

  // Candidate 3: [modelText, compactBadge, branchText] + fullHints
  if (row === undefined) {
    row = tryRow(modelText, modelW, getCompactBadge(), getCompactBadgeW(), branchText, branchW, fullHints, fullHintsW);
  }

  // Candidate 4: [modelText, compactBadge, branchText] + firstHintOnly
  if (row === undefined) {
    const fh = getFirstHint();
    if (fh !== fullHints) {
      row = tryRow(modelText, modelW, getCompactBadge(), getCompactBadgeW(), branchText, branchW, fh, getFirstHintW());
    }
  }

  // Candidate 5: [modelText, compactBadge, branchText] + ""
  if (row === undefined) {
    row = tryRow(modelText, modelW, getCompactBadge(), getCompactBadgeW(), branchText, branchW, "", 0);
  }

  // Candidate 6: [modelText, narrowBadge, branchText] + ""
  if (row === undefined && speed) {
    row = tryRow(modelText, modelW, getNarrowBadge(), getNarrowBadgeW(), branchText, branchW, "", 0);
  }

  // Candidate 7: [modelText, narrowBadge] + ""
  if (row === undefined) {
    row = tryRow(modelText, modelW, getNarrowBadge(), getNarrowBadgeW(), "", 0, "", 0);
  }

  let mainLines: string[];
  if (row !== undefined) {
    mainLines = [row];
  } else {
    const nb = getNarrowBadge();
    if (nb) {
      const badgeW = getNarrowBadgeW();
      const modelRoom = inner - badgeW - 2;
      if (modelRoom >= 6) {
        const clippedModel = fitTextNoColor(modelText, modelRoom, paint.noColor, ELLIPSIS_OPT);
        mainLines = [`${padLeft}${clippedModel}  ${nb}`];
      } else {
        mainLines = [`${padLeft}${fitTextNoColor(modelText, inner, paint.noColor, ELLIPSIS_OPT)}`];
        const overflow = selectFittingSpeedVariant(badgeVariants!, inner);
        if (overflow) {
          const paintedOverflow = overflow === "wide"
            ? getWideBadge()
            : overflow === "compact"
              ? getCompactBadge()
              : nb;
          mainLines.push(`${padLeft}${paintedOverflow}`);
        }
      }
    } else {
      mainLines = [`${padLeft}${fitTextNoColor(modelText, inner, paint.noColor, ELLIPSIS_OPT)}`];
    }
  }

  if (input.status) {
    mainLines.push(fitTextNoColor(`${padLeft}${paint.fg("muted", input.status)}`, safeWidth, paint.noColor, ELLIPSIS_OPT));
  }

  return mainLines;
}

interface CachedFooterFrame {
  width: number;
  modelId: string;
  branch: string | null;
  bashMode: boolean;
  rawStatus: string;
  speedTier: ActiveServiceTier | undefined;
  speedIconStyle: SpeedIconStyle | undefined;
  thinkingKey: string;
  expandKey: string;
  submitKey: string;
  clearKey: string;
  noColor: boolean;
  colorMode: ColorMode;
  appearance: string;
  themeToken: object | null | undefined;
  liveThemeKey: string;
  lines: string[];
}

export class AntigravityFooter implements Component {
  private unsubscribeBranch?: () => void;
  private cached?: CachedFooterFrame;

  constructor(private readonly options: FooterOptions) {}

  setBranchSubscription(unsubscribe: () => void): void {
    this.unsubscribeBranch?.();
    this.unsubscribeBranch = unsubscribe;
  }

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];

    const theme = this.options.getTheme();
    const keybindings = this.options.getKeybindings?.();
    const speed = this.options.getSpeed?.();
    const speedTier = speed?.tier;
    const speedIconStyle = speed?.iconStyle;
    const modelId = this.options.getModelId() ?? "No model";
    const branch = this.options.getBranch();
    const bashMode = this.options.isBashMode?.() ?? false;
    const rawStatus = this.options.getExtensionStatuses().get("status") ?? "";

    const thinkingKey = bashMode ? "" : bindingText(keybindings, "app.thinking.cycle");
    const expandKey = bashMode ? "" : bindingText(keybindings, "app.tools.expand");
    const submitKey = bashMode ? bindingText(keybindings, "tui.input.submit") : "";
    const clearKey = bashMode ? bindingText(keybindings, "app.clear") : "";

    const noColor = isNoColor();
    const themeToken = noColor ? null : getThemeMemoToken(theme);
    const appearance = noColor ? "" : (theme.appearance ?? "dark");
    const colorMode: ColorMode = noColor
      ? "truecolor"
      : (themeToken !== undefined && this.cached !== undefined && this.cached.themeToken === themeToken
        ? this.cached.colorMode
        : colorModeOf(theme));
    const liveThemeKey = themeToken === undefined ? footerLiveThemeKey(theme, colorMode) : "";

    const prev = this.cached;
    if (
      prev !== undefined
      && prev.width === safeWidth
      && prev.modelId === modelId
      && prev.branch === branch
      && prev.bashMode === bashMode
      && prev.rawStatus === rawStatus
      && prev.speedTier === speedTier
      && prev.speedIconStyle === speedIconStyle
      && prev.thinkingKey === thinkingKey
      && prev.expandKey === expandKey
      && prev.submitKey === submitKey
      && prev.clearKey === clearKey
      && prev.noColor === noColor
      && prev.appearance === appearance
      && prev.themeToken === themeToken
      && (themeToken !== undefined || (prev.colorMode === colorMode && prev.liveThemeKey === liveThemeKey))
    ) {
      return prev.lines.length === 1 ? [prev.lines[0]!] : prev.lines.slice();
    }

    const lines = renderAntigravityFooter({
      width: safeWidth,
      modelId,
      cwd: this.options.cwd,
      home: this.options.home,
      branch,
      bashMode,
      status: rawStatus ? sanitizeStatus(rawStatus) : "",
      speed,
      thinkingKey,
      expandKey,
      submitKey,
      clearKey,
      theme,
    });
    this.cached = {
      width: safeWidth,
      modelId,
      branch,
      bashMode,
      rawStatus,
      speedTier,
      speedIconStyle,
      thinkingKey,
      expandKey,
      submitKey,
      clearKey,
      noColor,
      colorMode,
      appearance,
      themeToken,
      liveThemeKey,
      lines,
    };
    return lines.length === 1 ? [lines[0]!] : lines.slice();
  }

  invalidate(): void {
    this.cached = undefined;
  }

  dispose(): void {
    this.unsubscribeBranch?.();
    this.unsubscribeBranch = undefined;
  }
}
