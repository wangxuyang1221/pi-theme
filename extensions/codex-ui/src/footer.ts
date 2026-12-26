import type { FooterOptions } from "../../../shared/ui/ui-options.js";
import { sanitizeStatus } from "../../../shared/ui/footer-status.js";
import {
  getSpeedBadgeVariants,
  paintThemedSpeedBadge,
  selectFittingSpeedVariant,
  speedBadgePaintSignature,
  type ActiveServiceTier,
  type SpeedBadgeVariants,
  type SpeedIconStyle,
} from "../../../shared/ui/service-tier.js";
import { isNoColor } from "../../../shared/ui/no-color.js";
import { basename } from "node:path";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";

import { fitToWidth, formatHomePath, normalizeWidth } from "../../../shared/ui/layout.js";
import { colorModeOf, paintSoftenedToken } from "./codex-palette.js";

type StatusLineScope = "model" | "path" | "branch" | "usage";
type FooterTone = StatusLineScope | "muted" | "dim" | "bashMode" | "speedWide" | "speedCompact" | "speedNarrow";

type FooterPart = {
  text: string;
  tone: FooterTone;
};

type FooterVariant = {
  parts: readonly FooterPart[];
};

type FooterItem = {
  key: string;
  variants: readonly FooterVariant[];
  priority: number;
  order: number;
  pinned?: boolean;
};

type FooterItemState = {
  item: FooterItem;
  variantIndex: number;
  hidden: boolean;
};

const ITEM_SEPARATOR = " · ";
const FOOTER_INDENT_COLS = 2;
const SHELL_MODE_LABEL = "Shell mode";

const SCOPE_TOKEN: Record<StatusLineScope, ThemeColor> = {
  model: "syntaxType",
  path: "syntaxString",
  branch: "syntaxFunction",
  usage: "syntaxNumber",
};

export class CodexFooter implements Component {
  private statusCache?: { raw: string; sanitized: string };
  private unsubscribeBranch: (() => void) | undefined;
  private cachedSnapshot: {
    width: number;
    theme: Theme;
    themeKey: string;
    colorMode: "truecolor" | "256color";
    modelId: string;
    thinking: string;
    branch: string | null;
    contextPercent: number | null | undefined;
    speedKey: string;
    lines: string[];
    overflowSpeed: string | undefined;
  } | undefined;

  private combined: {
    base: string[];
    overflowSpeed: string | undefined;
    width: number;
    status: string | undefined;
    rate: string | undefined;
    bashMode: boolean;
    theme: Theme;
    themeKey: string;
    colorMode: "truecolor" | "256color";
    lines: string[];
  } | undefined;

  constructor(private readonly options: FooterOptions) {}

  setBranchSubscription(unsubscribe: () => void): void {
    this.unsubscribeBranch?.();
    this.unsubscribeBranch = unsubscribe;
  }

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];
    const theme = this.options.getTheme();
    const colorMode = colorModeOf(theme);
    const themeKey = codexFooterThemeKey(theme, colorMode);
    const statuses = this.options.getExtensionStatuses();
    const rate = this.options.getRate?.();
    const bashMode = this.options.isBashMode?.() ?? false;
    const status = this.readStatus(statuses.get("status"));
    const speed = this.options.getSpeed?.();

    const rateSuffix = rate ? formatRateSlot(rate) : "";
    const remaining = Math.max(0, safeWidth - visibleWidth(rateSuffix));
    const { lines: base, overflowSpeed } = this.renderBase(remaining, theme, themeKey, colorMode, speed);

    const cached = this.reuseCombined(base, overflowSpeed, safeWidth, status, rate, bashMode, theme, themeKey, colorMode);
    if (cached) return cached.slice();

    const lines = composeFooter(base, overflowSpeed, safeWidth, remaining, rateSuffix, rate, bashMode, theme);
    if (status) {
      const indent = safeWidth > FOOTER_INDENT_COLS ? " ".repeat(FOOTER_INDENT_COLS) : "";
      const paintedStatus = isNoColor() ? `${indent}${status}` : theme.fg("muted", `${indent}${status}`);
      lines.push(fitToWidth(paintedStatus, safeWidth, { ellipsis: "…" }));
    }
    this.combined = { base, overflowSpeed, width: safeWidth, status, rate, bashMode, theme, themeKey, colorMode, lines };
    return lines.slice();
  }

  private reuseCombined(
    base: string[],
    overflowSpeed: string | undefined,
    width: number,
    status: string | undefined,
    rate: string | undefined,
    bashMode: boolean,
    theme: Theme,
    themeKey: string,
    colorMode: "truecolor" | "256color",
  ): string[] | undefined {
    const cached = this.combined;
    return cached?.base === base
      && cached.overflowSpeed === overflowSpeed
      && cached.width === width
      && cached.status === status
      && cached.rate === rate
      && cached.bashMode === bashMode
      && cached.theme === theme
      && cached.themeKey === themeKey
      && cached.colorMode === colorMode
      ? cached.lines
      : undefined;
  }

  private renderBase(
    width: number,
    theme: Theme,
    themeKey: string,
    colorMode: "truecolor" | "256color",
    speed: { tier: ActiveServiceTier; iconStyle: SpeedIconStyle } | undefined,
  ): { lines: string[]; overflowSpeed: string | undefined } {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return { lines: [], overflowSpeed: undefined };

    const modelId = this.options.getModelId() ?? "No model";
    const thinking = this.options.getThinkingLevel();
    const branch = this.options.getBranch();
    const contextPercent = this.options.getContextUsage()?.percent;
    const speedKey = speed ? `${speed.tier}:${speed.iconStyle}` : "";

    const cached = this.cachedSnapshot;
    if (
      cached?.width === safeWidth
      && cached.theme === theme
      && cached.themeKey === themeKey
      && cached.colorMode === colorMode
      && cached.modelId === modelId
      && cached.thinking === thinking
      && cached.branch === branch
      && cached.contextPercent === contextPercent
      && cached.speedKey === speedKey
    ) {
      return { lines: cached.lines, overflowSpeed: cached.overflowSpeed };
    }

    const input: FooterRenderInput = {
      width: safeWidth,
      modelId,
      thinking,
      cwd: this.options.cwd,
      home: this.options.home,
      branch,
      contextPercent,
      speed,
      theme,
    };
    const rendered = renderFooter(input);
    const lines = [rendered.line];
    this.cachedSnapshot = {
      width: safeWidth,
      theme,
      themeKey,
      colorMode,
      modelId,
      thinking,
      branch,
      contextPercent,
      speedKey,
      lines,
      overflowSpeed: rendered.overflowSpeed,
    };
    return { lines, overflowSpeed: rendered.overflowSpeed };
  }

  invalidate(): void {
    this.combined = undefined;
    this.cachedSnapshot = undefined;
  }

  dispose(): void {
    this.unsubscribeBranch?.();
    this.unsubscribeBranch = undefined;
  }

  private readStatus(raw: string | undefined): string | undefined {
    if (raw === undefined) {
      this.statusCache = undefined;
      return undefined;
    }

    const cached = this.statusCache;
    if (cached?.raw === raw) return cached.sanitized || undefined;

    const sanitized = sanitizeStatus(raw);
    this.statusCache = { raw, sanitized };
    return sanitized || undefined;
  }
}

function formatRateSlot(rate: string): string {
  const padding = " ".repeat(Math.max(0, 10 - visibleWidth(rate)));
  return ` ${padding}${rate} `;
}

function composeFooter(
  base: string[],
  overflowSpeed: string | undefined,
  width: number,
  remaining: number,
  rateSuffix: string,
  rate: string | undefined,
  bashMode: boolean,
  theme: Theme,
): string[] {
  const first = base[0] ?? "";
  const indent = width > FOOTER_INDENT_COLS ? " ".repeat(FOOTER_INDENT_COLS) : "";
  const appendOverflowSpeed = (out: string[]): string[] => {
    if (!overflowSpeed) return out;
    const speedW = visibleWidth(overflowSpeed);
    if (speedW > width) return out;
    const speedIndent = width >= speedW + FOOTER_INDENT_COLS ? " ".repeat(FOOTER_INDENT_COLS) : "";
    out.push(`${speedIndent}${overflowSpeed}`);
    return out;
  };

  const noColor = isNoColor();
  if (rateSuffix) {
    const tone: "dim" | "muted" = rate === "-- t/s" ? "dim" : "muted";
    const paintedRate = noColor ? rateSuffix : theme.fg(tone, rateSuffix);
    const line = first + " ".repeat(Math.max(0, remaining - visibleWidth(first))) + paintedRate;
    const row1 = remaining > 0 ? line : fitToWidth(line, width);
    const out = [row1];
    // Deterministic collision-free rule: when rate occupies right edge, Shell mode moves to its own passive row.
    if (bashMode) {
      const shellLabel = noColor ? SHELL_MODE_LABEL : theme.fg("bashMode", SHELL_MODE_LABEL);
      out.push(fitToWidth(`${indent}${shellLabel}`, width, { ellipsis: "…" }));
    }
    return appendOverflowSpeed(out);
  }

  if (bashMode) {
    const badge = noColor ? SHELL_MODE_LABEL : theme.fg("bashMode", SHELL_MODE_LABEL);
    const badgeWidth = visibleWidth(badge);
    const firstWidth = visibleWidth(first);
    // Fit Shell mode right-aligned on row 1 when >= 2 cols breathing room; otherwise place on passive row 2.
    if (firstWidth + 2 + badgeWidth + 1 <= width) {
      const gap = width - firstWidth - badgeWidth - 1;
      return appendOverflowSpeed([`${first}${" ".repeat(gap)}${badge} `]);
    }
    return appendOverflowSpeed([
      first,
      fitToWidth(`${indent}${badge}`, width, { ellipsis: "…" }),
    ]);
  }

  return appendOverflowSpeed([first]);
}

type FooterRenderInput = {
  width: number;
  modelId: string;
  thinking: string;
  cwd: string;
  home?: string;
  branch: string | null;
  contextPercent: number | null | undefined;
  speed?: { tier: ActiveServiceTier; iconStyle: SpeedIconStyle };
  theme: Theme;
};

function renderFooter(input: FooterRenderInput): { line: string; overflowSpeed: string | undefined } {
  const indent = input.width > FOOTER_INDENT_COLS ? FOOTER_INDENT_COLS : 0;
  const contentWidth = Math.max(0, input.width - indent);
  const badge = input.speed ? getSpeedBadgeVariants(input.speed.tier, input.speed.iconStyle) : undefined;
  const states = buildItems(input, badge).map((item) => ({
    item,
    variantIndex: 0,
    hidden: false,
  }));

  fitItems(states, contentWidth);

  const speedState = states.find((state) => state.item.key === "speed");
  let overflowSpeed: string | undefined;
  if (input.speed && badge && speedState?.hidden) {
    const maxOverflow = Math.max(0, input.width - indent);
    const variantKey = selectFittingSpeedVariant(badge, maxOverflow) ?? selectFittingSpeedVariant(badge, input.width);
    if (variantKey) {
      overflowSpeed = paintThemedSpeedBadge(input.speed.tier, variantKey, input.theme, input.speed.iconStyle);
    }
  }

  const noColor = isNoColor();
  const sep = noColor ? ITEM_SEPARATOR : input.theme.fg("muted", ITEM_SEPARATOR);
  const content = visibleStates(states)
    .map((state) => {
      const current = state.item.variants[state.variantIndex];
      return current ? renderVariant(current, input.theme, input.speed, noColor) : "";
    })
    .filter(Boolean)
    .join(sep);
  const prefix = indent > 0 ? " ".repeat(indent) : "";
  return {
    line: fitToWidth(`${prefix}${content}`, input.width, { ellipsis: "…" }),
    overflowSpeed,
  };
}

function buildItems(input: FooterRenderInput, badge: SpeedBadgeVariants | undefined): FooterItem[] {
  const items: FooterItem[] = [
    createModelItem(input.modelId, input.thinking),
    createPathItem(input.cwd, input.home),
  ];

  if (badge) {
    items.push(createSpeedItem(badge));
  }

  if (input.branch) {
    items.push(createBranchItem(input.branch));
  }

  const context = createContextItem(input.contextPercent);
  if (context) items.push(context);
  return items;
}

function createSpeedItem(badge: SpeedBadgeVariants): FooterItem {
  return {
    key: "speed",
    priority: 92,
    order: 50,
    variants: uniqueVariants([
      variant(part(badge.wide, "speedWide")),
      variant(part(badge.compact, "speedCompact")),
      variant(part(badge.narrow, "speedNarrow")),
    ]),
  };
}

function createModelItem(modelId: string, thinking: string): FooterItem {
  return {
    key: "model",
    priority: 100,
    order: 0,
    pinned: true,
    variants: uniqueVariants([
      variant(part(`${modelId} ${thinking}`, "model")),
      variant(part(modelId, "model")),
      variant(part(truncateToWidth(modelId, 24, "…"), "model")),
    ]),
  };
}

function createPathItem(cwd: string, home: string | undefined): FooterItem {
  const path = formatHomePath(cwd, home);
  const project = basename(cwd) || path;
  return {
    key: "path",
    priority: 60,
    order: 100,
    variants: uniqueVariants([
      variant(part(path, "path")),
      variant(part(project, "path")),
    ]),
  };
}

function createBranchItem(branch: string): FooterItem {
  return {
    key: "branch",
    priority: 70,
    order: 150,
    variants: uniqueVariants([
      variant(part(branch, "branch")),
      variant(part(truncateToWidth(branch, 22, "…"), "branch")),
    ]),
  };
}

function createContextItem(percent: number | null | undefined): FooterItem | undefined {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return undefined;

  const left = Math.round(100 - Math.max(0, Math.min(100, percent)));
  return {
    key: "context",
    priority: 85,
    order: 200,
    pinned: true,
    variants: uniqueVariants([
      variant(part(`Context ${left}% left`, "usage")),
      variant(part(`${left}% left`, "usage")),
      variant(part(`${left}%`, "usage")),
    ]),
  };
}

function fitItems(states: FooterItemState[], width: number): void {
  while (measureStates(states) > width) {
    const downgrade = states
      .filter((state) => !state.hidden && state.variantIndex + 1 < state.item.variants.length)
      .map((state) => ({ state, ...nextShorterVariant(state) }))
      .filter(({ saving }) => saving > 0)
      .sort((left, right) => (
        left.state.item.priority - right.state.item.priority
        || right.saving - left.saving
        || right.state.item.order - left.state.item.order
      ))[0];
    const removable = states
      .filter((state) => !state.hidden && !state.item.pinned)
      .sort((left, right) => (
        left.item.priority - right.item.priority
        || right.item.order - left.item.order
      ))[0];

    if (downgrade && (!removable || downgrade.state.item.priority <= removable.item.priority)) {
      downgrade.state.variantIndex = downgrade.index;
      continue;
    }
    if (!removable) break;
    removable.hidden = true;
  }
}

function measureStates(states: readonly FooterItemState[]): number {
  const visible = visibleStates(states);
  return visible.reduce((total, state) => total + currentVariantWidth(state), 0)
    + visibleWidth(ITEM_SEPARATOR) * Math.max(0, visible.length - 1);
}

function visibleStates(states: readonly FooterItemState[]): FooterItemState[] {
  return states
    .filter((state) => !state.hidden)
    .sort((left, right) => left.item.order - right.item.order || left.item.key.localeCompare(right.item.key));
}

function nextShorterVariant(state: FooterItemState): { index: number; saving: number } {
  const width = currentVariantWidth(state);
  for (let index = state.variantIndex + 1; index < state.item.variants.length; index++) {
    const saving = width - variantWidth(state.item.variants[index]!);
    if (saving > 0) return { index, saving };
  }
  return { index: state.variantIndex, saving: 0 };
}

function currentVariantWidth(state: FooterItemState): number {
  const current = state.item.variants[state.variantIndex];
  return current ? variantWidth(current) : 0;
}

function variantWidth(value: FooterVariant): number {
  return value.parts.reduce((total, item) => total + visibleWidth(item.text), 0);
}

function codexFooterThemeKey(theme: Theme, colorMode: "truecolor" | "256color"): string {
  const noColor = isNoColor() ? "1" : "0";
  const parts = [
    colorMode,
    theme.appearance ?? "dark",
    noColor,
    speedBadgePaintSignature(theme),
  ];
  if (noColor === "0" && typeof theme.getFgAnsi === "function") {
    for (const token of ["muted", "dim", "bashMode", "syntaxType", "syntaxString", "syntaxFunction", "syntaxNumber"] as const) {
      parts.push(theme.getFgAnsi(token));
    }
  }
  return parts.join("\0");
}

function renderVariant(
  value: FooterVariant,
  theme: Theme,
  speed?: { tier: ActiveServiceTier; iconStyle: SpeedIconStyle },
  noColor = isNoColor(),
): string {
  return value.parts.map((item) => {
    if (item.tone === "speedWide") return speed ? paintThemedSpeedBadge(speed.tier, "wide", theme, speed.iconStyle) : item.text;
    if (item.tone === "speedCompact") return speed ? paintThemedSpeedBadge(speed.tier, "compact", theme, speed.iconStyle) : item.text;
    if (item.tone === "speedNarrow") return speed ? paintThemedSpeedBadge(speed.tier, "narrow", theme, speed.iconStyle) : item.text;
    if (noColor) return item.text;
    if (isStatusLineScope(item.tone)) return paintSoftenedToken(theme, SCOPE_TOKEN[item.tone], item.text);
    return theme.fg(item.tone, item.text);
  }).join("");
}

function isStatusLineScope(tone: FooterTone): tone is StatusLineScope {
  return tone === "model" || tone === "path" || tone === "branch" || tone === "usage";
}

function uniqueVariants(values: readonly FooterVariant[]): FooterVariant[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.parts.map((item) => item.text).join("");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function variant(...parts: FooterPart[]): FooterVariant {
  return { parts };
}

function part(text: string, tone: FooterTone): FooterPart {
  return { text, tone };
}
