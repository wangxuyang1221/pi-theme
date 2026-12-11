import type { FooterOptions } from "../../../shared/ui/ui-options.js";
import { sanitizeStatus } from "../../../shared/ui/footer-status.js";
import {
  getSpeedBadgeVariants,
  isNoColorEnv,
  paintThemedSpeedBadge,
  selectFittingSpeedVariant,
  speedBadgePaintSignature,
  type ActiveServiceTier,
  type SpeedBadgeVariants,
  type SpeedIconStyle,
} from "../../../shared/ui/service-tier.js";
import { basename } from "node:path";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";

import { fastVisibleWidth, fitToWidth, formatHomePath, normalizeWidth } from "../../../shared/ui/layout.js";
import { canMemoizeTheme } from "../../../shared/ui/theme-fingerprint.js";
import { colorModeOf, paintSoftenedToken } from "./codex-palette.js";

type StatusLineScope = "model" | "path" | "branch" | "usage";
type FooterTone = StatusLineScope | "muted" | "dim" | "bashMode" | "speedWide" | "speedCompact" | "speedNarrow";

type FooterPart = {
  text: string;
  tone: FooterTone;
};

type FooterVariant = {
  parts: readonly FooterPart[];
  width: number;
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
const ITEM_SEPARATOR_WIDTH = 3;
const FOOTER_INDENT_COLS = 2;
const SHELL_MODE_LABEL = "Shell mode";
const SHELL_MODE_LABEL_WIDTH = SHELL_MODE_LABEL.length;

const SCOPE_TOKEN: Record<StatusLineScope, ThemeColor> = {
  model: "syntaxType",
  path: "syntaxString",
  branch: "syntaxFunction",
  usage: "syntaxNumber",
};

const FOOTER_FG_TOKENS = [
  "muted",
  "dim",
  "bashMode",
  "syntaxType",
  "syntaxString",
  "syntaxFunction",
  "syntaxNumber",
] as const;

interface CachedFooterThemeKey {
  colors: unknown;
  appearance: unknown;
  colorMode: "truecolor" | "256color";
  colorKey?: string;
  noColorKey?: string;
}

const footerThemeKeyCache = new WeakMap<Theme, CachedFooterThemeKey>();
let nextFooterThemeId = 0;

function measureWidth(text: string): number {
  const fast = fastVisibleWidth(text);
  return fast >= 0 ? fast : visibleWidth(text);
}

export class CodexFooter implements Component {
  private statusCache?: { raw: string; sanitized: string };
  private rateCache?: { rate: string; suffix: string; width: number };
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
    firstWidth: number;
    overflowSpeed: string | undefined;
    overflowSpeedWidth: number;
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
    const noColor = isNoColorEnv();
    const themeKey = codexFooterThemeKey(theme, colorMode, noColor);
    const statuses = this.options.getExtensionStatuses();
    const rate = this.options.getRate?.();
    const bashMode = this.options.isBashMode?.() ?? false;
    const status = this.readStatus(statuses.get("status"));
    const speed = this.options.getSpeed?.();

    let rateSuffix = "";
    let rateSuffixWidth = 0;
    if (rate) {
      const cachedRate = this.rateCache;
      if (cachedRate && cachedRate.rate === rate) {
        rateSuffix = cachedRate.suffix;
        rateSuffixWidth = cachedRate.width;
      } else {
        const rateW = measureWidth(rate);
        const pad = Math.max(0, 10 - rateW);
        rateSuffix = ` ${" ".repeat(pad)}${rate} `;
        rateSuffixWidth = 2 + pad + rateW;
        this.rateCache = { rate, suffix: rateSuffix, width: rateSuffixWidth };
      }
    }
    const remaining = Math.max(0, safeWidth - rateSuffixWidth);
    const baseResult = this.renderBase(remaining, theme, themeKey, colorMode, noColor, speed);
    const base = baseResult.lines;
    const overflowSpeed = baseResult.overflowSpeed;

    const cached = this.combined;
    if (
      cached !== undefined
      && cached.base === base
      && cached.overflowSpeed === overflowSpeed
      && cached.width === safeWidth
      && cached.status === status
      && cached.rate === rate
      && cached.bashMode === bashMode
      && cached.theme === theme
      && cached.themeKey === themeKey
      && cached.colorMode === colorMode
    ) {
      return cached.lines.slice();
    }

    const lines = composeFooter(
      base,
      baseResult.firstWidth,
      overflowSpeed,
      baseResult.overflowSpeedWidth,
      safeWidth,
      remaining,
      rateSuffix,
      rate,
      bashMode,
      theme,
      noColor,
    );
    if (status) {
      const indent = safeWidth > FOOTER_INDENT_COLS ? " ".repeat(FOOTER_INDENT_COLS) : "";
      const paintedStatus = noColor ? `${indent}${status}` : theme.fg("muted", `${indent}${status}`);
      lines.push(fitToWidth(paintedStatus, safeWidth, { ellipsis: "…" }));
    }
    this.combined = { base, overflowSpeed, width: safeWidth, status, rate, bashMode, theme, themeKey, colorMode, lines };
    return lines.slice();
  }

  private renderBase(
    width: number,
    theme: Theme,
    themeKey: string,
    colorMode: "truecolor" | "256color",
    noColor: boolean,
    speed: { tier: ActiveServiceTier; iconStyle: SpeedIconStyle } | undefined,
  ): { lines: string[]; firstWidth: number; overflowSpeed: string | undefined; overflowSpeedWidth: number } {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return { lines: [], firstWidth: 0, overflowSpeed: undefined, overflowSpeedWidth: 0 };

    const modelId = this.options.getModelId() ?? "No model";
    const thinking = this.options.getThinkingLevel();
    const branch = this.options.getBranch();
    const contextPercent = this.options.getContextUsage()?.percent;
    const speedKey = speed ? `${speed.tier}:${speed.iconStyle}` : "";

    const cached = this.cachedSnapshot;
    if (
      cached !== undefined
      && cached.width === safeWidth
      && cached.theme === theme
      && cached.themeKey === themeKey
      && cached.colorMode === colorMode
      && cached.modelId === modelId
      && cached.thinking === thinking
      && cached.branch === branch
      && cached.contextPercent === contextPercent
      && cached.speedKey === speedKey
    ) {
      return {
        lines: cached.lines,
        firstWidth: cached.firstWidth,
        overflowSpeed: cached.overflowSpeed,
        overflowSpeedWidth: cached.overflowSpeedWidth,
      };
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
      noColor,
    };
    const rendered = renderFooter(input);
    const lines = [rendered.line];
    const firstWidth = measureWidth(rendered.line);
    const overflowSpeedWidth = rendered.overflowSpeed ? measureWidth(rendered.overflowSpeed) : 0;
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
      firstWidth,
      overflowSpeed: rendered.overflowSpeed,
      overflowSpeedWidth,
    };
    return { lines, firstWidth, overflowSpeed: rendered.overflowSpeed, overflowSpeedWidth };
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

function composeFooter(
  base: string[],
  firstWidth: number,
  overflowSpeed: string | undefined,
  overflowSpeedWidth: number,
  width: number,
  remaining: number,
  rateSuffix: string,
  rate: string | undefined,
  bashMode: boolean,
  theme: Theme,
  noColor: boolean,
): string[] {
  const first = base[0] ?? "";
  const indent = width > FOOTER_INDENT_COLS ? " ".repeat(FOOTER_INDENT_COLS) : "";
  const appendOverflowSpeed = (out: string[]): string[] => {
    if (!overflowSpeed || overflowSpeedWidth > width) return out;
    const speedIndent = width >= overflowSpeedWidth + FOOTER_INDENT_COLS ? " ".repeat(FOOTER_INDENT_COLS) : "";
    out.push(`${speedIndent}${overflowSpeed}`);
    return out;
  };

  if (rateSuffix) {
    const tone: "dim" | "muted" = rate === "-- t/s" ? "dim" : "muted";
    const paintedRate = noColor ? rateSuffix : theme.fg(tone, rateSuffix);
    const gap = remaining > firstWidth ? " ".repeat(remaining - firstWidth) : "";
    const line = first + gap + paintedRate;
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
    // Fit Shell mode right-aligned on row 1 when >= 2 cols breathing room; otherwise place on passive row 2.
    if (firstWidth + 2 + SHELL_MODE_LABEL_WIDTH + 1 <= width) {
      const gap = width - firstWidth - SHELL_MODE_LABEL_WIDTH - 1;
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
  noColor: boolean;
};

function renderFooter(input: FooterRenderInput): { line: string; overflowSpeed: string | undefined } {
  const indent = input.width > FOOTER_INDENT_COLS ? FOOTER_INDENT_COLS : 0;
  const contentWidth = Math.max(0, input.width - indent);
  const badge = input.speed ? getSpeedBadgeVariants(input.speed.tier, input.speed.iconStyle) : undefined;
  // Items are built in ascending order (0, 50, 100, 150, 200), matching visibleStates ordering.
  const items = buildItems(input, badge);
  const states = new Array<FooterItemState>(items.length);
  for (let i = 0; i < items.length; i++) {
    states[i] = { item: items[i]!, variantIndex: 0, hidden: false };
  }

  fitItems(states, contentWidth);

  let overflowSpeed: string | undefined;
  if (input.speed && badge) {
    let speedHidden = false;
    for (let i = 0; i < states.length; i++) {
      const state = states[i]!;
      if (state.item.key === "speed") {
        speedHidden = state.hidden;
        break;
      }
    }
    if (speedHidden) {
      const maxOverflow = Math.max(0, input.width - indent);
      const variantKey = selectFittingSpeedVariant(badge, maxOverflow) ?? selectFittingSpeedVariant(badge, input.width);
      if (variantKey) {
        overflowSpeed = paintThemedSpeedBadge(input.speed.tier, variantKey, input.theme, input.speed.iconStyle);
      }
    }
  }

  const noColor = input.noColor;
  const sep = noColor ? ITEM_SEPARATOR : input.theme.fg("muted", ITEM_SEPARATOR);
  let content = "";
  for (let i = 0; i < states.length; i++) {
    const state = states[i]!;
    if (state.hidden) continue;
    const current = state.item.variants[state.variantIndex];
    if (!current) continue;
    const rendered = renderVariant(current, input.theme, input.speed, noColor);
    if (!rendered) continue;
    content = content ? `${content}${sep}${rendered}` : rendered;
  }
  const prefix = indent > 0 ? " ".repeat(indent) : "";
  return {
    line: fitToWidth(`${prefix}${content}`, input.width, { ellipsis: "…" }),
    overflowSpeed,
  };
}

function buildItems(input: FooterRenderInput, badge: SpeedBadgeVariants | undefined): FooterItem[] {
  const items: FooterItem[] = [createModelItem(input.modelId, input.thinking)];

  if (badge) {
    items.push(createSpeedItem(badge));
  }

  items.push(createPathItem(input.cwd, input.home));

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
      singleVariant(badge.wide, "speedWide"),
      singleVariant(badge.compact, "speedCompact"),
      singleVariant(badge.narrow, "speedNarrow"),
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
      singleVariant(`${modelId} ${thinking}`, "model"),
      singleVariant(modelId, "model"),
      singleVariant(truncateToWidth(modelId, 24, "…"), "model"),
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
      singleVariant(path, "path"),
      singleVariant(project, "path"),
    ]),
  };
}

function createBranchItem(branch: string): FooterItem {
  return {
    key: "branch",
    priority: 70,
    order: 150,
    variants: uniqueVariants([
      singleVariant(branch, "branch"),
      singleVariant(truncateToWidth(branch, 22, "…"), "branch"),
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
      singleVariant(`Context ${left}% left`, "usage"),
      singleVariant(`${left}% left`, "usage"),
      singleVariant(`${left}%`, "usage"),
    ]),
  };
}

function fitItems(states: FooterItemState[], width: number): void {
  const len = states.length;
  while (true) {
    let visibleCount = 0;
    let totalWidth = 0;
    for (let i = 0; i < len; i++) {
      const state = states[i]!;
      if (state.hidden) continue;
      visibleCount++;
      const current = state.item.variants[state.variantIndex];
      if (current) totalWidth += current.width;
    }
    if (visibleCount > 1) {
      totalWidth += ITEM_SEPARATOR_WIDTH * (visibleCount - 1);
    }
    if (totalWidth <= width) break;

    let bestDowngrade: FooterItemState | undefined;
    let bestDowngradeIndex = 0;
    let bestDowngradeSaving = 0;
    let bestRemovable: FooterItemState | undefined;

    for (let i = 0; i < len; i++) {
      const state = states[i]!;
      if (state.hidden) continue;
      const item = state.item;

      if (state.variantIndex + 1 < item.variants.length) {
        const currentW = item.variants[state.variantIndex]!.width;
        for (let idx = state.variantIndex + 1; idx < item.variants.length; idx++) {
          const saving = currentW - item.variants[idx]!.width;
          if (saving > 0) {
            if (
              bestDowngrade === undefined
              || item.priority < bestDowngrade.item.priority
              || (item.priority === bestDowngrade.item.priority && (
                saving > bestDowngradeSaving
                || (saving === bestDowngradeSaving && item.order > bestDowngrade.item.order)
              ))
            ) {
              bestDowngrade = state;
              bestDowngradeIndex = idx;
              bestDowngradeSaving = saving;
            }
            break;
          }
        }
      }

      if (!item.pinned) {
        if (
          bestRemovable === undefined
          || item.priority < bestRemovable.item.priority
          || (item.priority === bestRemovable.item.priority && item.order > bestRemovable.item.order)
        ) {
          bestRemovable = state;
        }
      }
    }

    if (bestDowngrade && (!bestRemovable || bestDowngrade.item.priority <= bestRemovable.item.priority)) {
      bestDowngrade.variantIndex = bestDowngradeIndex;
      continue;
    }
    if (!bestRemovable) break;
    bestRemovable.hidden = true;
  }
}

function codexFooterThemeKey(theme: Theme, colorMode: "truecolor" | "256color", noColor: boolean): string {
  if (canMemoizeTheme(theme)) {
    const colors = theme.colors;
    const appearance = theme.appearance ?? "dark";
    let entry = footerThemeKeyCache.get(theme);
    if (
      entry === undefined
      || entry.colors !== colors
      || entry.appearance !== appearance
      || entry.colorMode !== colorMode
    ) {
      const id = `cf${nextFooterThemeId++}`;
      entry = {
        colors,
        appearance,
        colorMode,
        colorKey: `${id}:0`,
        noColorKey: `${id}:1`,
      };
      footerThemeKeyCache.set(theme, entry);
    }
    return noColor ? entry.noColorKey! : entry.colorKey!;
  }

  const noColorFlag = noColor ? "1" : "0";
  const parts = [
    colorMode,
    theme.appearance ?? "dark",
    noColorFlag,
    speedBadgePaintSignature(theme),
  ];
  if (!noColor && typeof theme.getFgAnsi === "function") {
    for (let i = 0; i < FOOTER_FG_TOKENS.length; i++) {
      parts.push(theme.getFgAnsi(FOOTER_FG_TOKENS[i]!));
    }
  }
  return parts.join("\0");
}

function renderVariant(
  value: FooterVariant,
  theme: Theme,
  speed: { tier: ActiveServiceTier; iconStyle: SpeedIconStyle } | undefined,
  noColor: boolean,
): string {
  const parts = value.parts;
  if (parts.length === 1) {
    return renderPart(parts[0]!, theme, speed, noColor);
  }
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    out += renderPart(parts[i]!, theme, speed, noColor);
  }
  return out;
}

function renderPart(
  item: FooterPart,
  theme: Theme,
  speed: { tier: ActiveServiceTier; iconStyle: SpeedIconStyle } | undefined,
  noColor: boolean,
): string {
  if (item.tone === "speedWide") return speed ? paintThemedSpeedBadge(speed.tier, "wide", theme, speed.iconStyle) : item.text;
  if (item.tone === "speedCompact") return speed ? paintThemedSpeedBadge(speed.tier, "compact", theme, speed.iconStyle) : item.text;
  if (item.tone === "speedNarrow") return speed ? paintThemedSpeedBadge(speed.tier, "narrow", theme, speed.iconStyle) : item.text;
  if (noColor) return item.text;
  if (isStatusLineScope(item.tone)) return paintSoftenedToken(theme, SCOPE_TOKEN[item.tone], item.text);
  return theme.fg(item.tone, item.text);
}

function isStatusLineScope(tone: FooterTone): tone is StatusLineScope {
  return tone === "model" || tone === "path" || tone === "branch" || tone === "usage";
}

function uniqueVariants(values: readonly FooterVariant[]): FooterVariant[] {
  const out: FooterVariant[] = [];
  for (let i = 0; i < values.length; i++) {
    const candidate = values[i]!;
    const key = candidate.parts.length === 1 ? candidate.parts[0]!.text : candidate.parts.map((item) => item.text).join("");
    let duplicate = false;
    for (let j = 0; j < out.length; j++) {
      const existing = out[j]!;
      const existingKey = existing.parts.length === 1 ? existing.parts[0]!.text : existing.parts.map((item) => item.text).join("");
      if (existingKey === key) {
        duplicate = true;
        break;
      }
    }
    if (!duplicate) out.push(candidate);
  }
  return out;
}

function singleVariant(text: string, tone: FooterTone): FooterVariant {
  return { parts: [{ text, tone }], width: measureWidth(text) };
}
