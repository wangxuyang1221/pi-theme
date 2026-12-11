import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type Component } from "@earendil-works/pi-tui";
import { sanitizeStatus } from "../../../shared/ui/footer-status.js";
import { bindingText } from "../../../shared/ui/keybinding-hints.js";
import { formatHomePath, middleEllipsis, normalizeWidth } from "../../../shared/ui/layout.js";
import {
  getSpeedBadgeVariants,
  paintThemedSpeedBadge,
  selectFittingSpeedVariant,
  speedBadgePaintSignature,
  type ActiveServiceTier,
  type SpeedIconStyle,
} from "../../../shared/ui/service-tier.js";
import type { FooterOptions } from "../../../shared/ui/ui-options.js";
import { joinFittingHints, type HintPair } from "./hints.js";
import { agPaint, colorModeOf, fitText, isNoColor, type AgPainter } from "./palette.js";

const FOOTER_TOKENS: readonly ThemeColor[] = ["text", "muted", "dim", "accent", "mdCode"];

function footerThemeKey(theme: Theme): string {
  const noColor = isNoColor();
  const mode = colorModeOf(theme);
  const sig = speedBadgePaintSignature(theme);
  if (noColor) return `${mode}\0nc\0${sig}`;
  const parts: string[] = [mode, theme.appearance ?? "dark", sig];
  for (const token of FOOTER_TOKENS) parts.push(theme.fg(token, "x"));
  parts.push(theme.bold("x"));
  return parts.join("\0");
}

function splitLeftRight(left: string, right: string, innerWidth: number): string | undefined {
  const lw = visibleWidth(left);
  const rw = visibleWidth(right);
  if (rw === 0) return lw <= innerWidth ? left : undefined;
  const gap = innerWidth - lw - rw;
  if (gap < 2) return undefined;
  return `${left}${" ".repeat(gap)}${right}`;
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
  const homePath = formatHomePath(input.cwd, input.home);
  const cwdText = paint.fg("muted", middleEllipsis(homePath, 32));
  const branchText = input.branch ? paint.fg("mdCode", `⎇ ${input.branch}`) : "";
  const cwdAndBranch = branchText ? `${cwdText} ${branchText}` : cwdText;

  const badgeVariants = input.speed
    ? getSpeedBadgeVariants(input.speed.tier, input.speed.iconStyle)
    : undefined;
  const paintBadge = (variant: "wide" | "compact" | "narrow"): string => {
    if (!input.speed || !badgeVariants) return "";
    return paintThemedSpeedBadge(input.speed.tier, variant, input.theme, input.speed.iconStyle);
  };
  const wideBadge = paintBadge("wide");
  const compactBadge = paintBadge("compact");
  const narrowBadge = paintBadge("narrow");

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
  const firstHintOnly = hintItems.length > 0 ? joinFittingHints(paint, [hintItems[0]!], inner) : "";

  const joinParts = (parts: readonly string[], sep: string): string => parts.filter(Boolean).join(sep);

  const tryLine = (leftParts: readonly string[], right: string): string | undefined => {
    const left = joinParts(leftParts, "  ");
    const row = splitLeftRight(left, right, inner);
    return row !== undefined ? `${padLeft}${row}` : undefined;
  };

  let mainLines: string[] | undefined;

  const candidates: Array<() => string | undefined> = [
    () => tryLine([modelText, wideBadge, cwdAndBranch], fullHints),
    () => tryLine([modelText, compactBadge, cwdAndBranch], fullHints),
    () => tryLine([modelText, compactBadge, cwdAndBranch], firstHintOnly),
    () => tryLine([modelText, compactBadge, branchText], fullHints),
    () => tryLine([modelText, compactBadge, branchText], firstHintOnly),
    () => tryLine([modelText, compactBadge, branchText], ""),
    () => tryLine([modelText, narrowBadge, branchText], ""),
    () => tryLine([modelText, narrowBadge], ""),
  ];

  for (const build of candidates) {
    const row = build();
    if (row !== undefined) {
      mainLines = [row];
      break;
    }
  }

  if (!mainLines) {
    if (narrowBadge) {
      const badgeW = visibleWidth(narrowBadge);
      const modelRoom = inner - badgeW - 2;
      if (modelRoom >= 6) {
        const clippedModel = fitText(modelText, modelRoom, { ellipsis: "…" });
        mainLines = [`${padLeft}${clippedModel}  ${narrowBadge}`];
      } else {
        mainLines = [`${padLeft}${fitText(modelText, inner, { ellipsis: "…" })}`];
        const overflow = selectFittingSpeedVariant(badgeVariants!, inner);
        if (overflow) {
          mainLines.push(`${padLeft}${paintBadge(overflow)}`);
        }
      }
    } else {
      mainLines = [`${padLeft}${fitText(modelText, inner, { ellipsis: "…" })}`];
    }
  }

  if (input.status) {
    mainLines.push(fitText(`${padLeft}${paint.fg("muted", input.status)}`, safeWidth, { ellipsis: "…" }));
  }

  return mainLines;
}

type FooterInputs = readonly [
  width: number,
  modelId: string,
  branch: string | null,
  bashMode: boolean,
  rawStatus: string,
  speedKey: string,
  thinkingKey: string,
  expandKey: string,
  submitKey: string,
  clearKey: string,
  theme: Theme,
  themeKey: string,
];

export class AntigravityFooter implements Component {
  private unsubscribeBranch?: () => void;
  private cached?: { inputs: FooterInputs; lines: string[] };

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
    const speedKey = speed ? `${speed.tier}:${speed.iconStyle}` : "";
    const thinkingKey = bindingText(keybindings, "app.thinking.cycle");
    const expandKey = bindingText(keybindings, "app.tools.expand");
    const submitKey = bindingText(keybindings, "tui.input.submit");
    const clearKey = bindingText(keybindings, "app.clear");
    const modelId = this.options.getModelId() ?? "No model";
    const branch = this.options.getBranch();
    const bashMode = this.options.isBashMode?.() ?? false;
    const rawStatus = this.options.getExtensionStatuses().get("status") ?? "";

    const inputs: FooterInputs = [
      safeWidth,
      modelId,
      branch,
      bashMode,
      rawStatus,
      speedKey,
      thinkingKey,
      expandKey,
      submitKey,
      clearKey,
      theme,
      footerThemeKey(theme),
    ];
    if (this.cached && this.cached.inputs.every((value, idx) => Object.is(value, inputs[idx]))) {
      return this.cached.lines.slice();
    }

    const lines = renderAntigravityFooter({
      width: safeWidth,
      modelId,
      cwd: this.options.cwd,
      home: this.options.home,
      branch,
      bashMode,
      status: sanitizeStatus(rawStatus),
      speed,
      thinkingKey,
      expandKey,
      submitKey,
      clearKey,
      theme,
    });
    this.cached = { inputs, lines };
    return lines.slice();
  }

  invalidate(): void {
    this.cached = undefined;
  }

  dispose(): void {
    this.unsubscribeBranch?.();
    this.unsubscribeBranch = undefined;
  }
}
