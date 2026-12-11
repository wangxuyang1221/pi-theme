import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

export const SERVICE_TIER_PROBE = "pi-ext/service-tier/probe";
export const SERVICE_TIER_ANNOUNCE = "pi-ext/service-tier/announce";
/** Prefix with `\t` (sorts before space, `_`, `!`, digits, and letters in UCA `localeCompare`) so Stock Pi places the short speed badge first and trailing truncation never splits the double bolt. */
export const SERVICE_TIER_STATUS_KEY = "\tpi-ext/service-tier";

export type ServiceTier = "default" | "priority" | "ultrafast";
export type ActiveServiceTier = "priority" | "ultrafast";
export type SpeedIconStyle = "nf-md" | "unicode";

export interface SpeedHandleV1 {
  readonly protocol: 1;
  getActive(): ActiveServiceTier | undefined;
  getIconStyle?(): SpeedIconStyle;
  subscribe(listener: () => void): () => void;
}

export interface ServiceTierProbePayload {
  protocol: 1;
  handle?: SpeedHandleV1;
}

export interface SpeedBadgeVariants {
  readonly tier: ActiveServiceTier;
  readonly icon: string;
  readonly wide: string;
  readonly compact: string;
  readonly narrow: string;
  readonly wideLabel: string;
  readonly compactLabel: string;
}

export const DEFAULT_SPEED_ICON_STYLE: SpeedIconStyle = "nf-md";

const ICON_GLYPHS: Record<SpeedIconStyle, Record<ActiveServiceTier, string>> = {
  "nf-md": {
    priority: "\u{F140B}",
    ultrafast: "\u{F140B}\u{F140B}",
  },
  unicode: {
    priority: "↯",
    ultrafast: "↯↯",
  },
};

function createBadgeVariants(tier: ActiveServiceTier, style: SpeedIconStyle): SpeedBadgeVariants {
  const icon = ICON_GLYPHS[style][tier];
  if (tier === "ultrafast") {
    return Object.freeze({
      tier,
      icon,
      wide: `${icon} ultrafast`,
      compact: `${icon} ultra`,
      narrow: icon,
      wideLabel: " ultrafast",
      compactLabel: " ultra",
    });
  }
  return Object.freeze({
    tier,
    icon,
    wide: `${icon} fast`,
    compact: `${icon} fast`,
    narrow: icon,
    wideLabel: " fast",
    compactLabel: " fast",
  });
}

const STATIC_BADGE_VARIANTS: Record<SpeedIconStyle, Record<ActiveServiceTier, SpeedBadgeVariants>> = {
  "nf-md": {
    priority: createBadgeVariants("priority", "nf-md"),
    ultrafast: createBadgeVariants("ultrafast", "nf-md"),
  },
  unicode: {
    priority: createBadgeVariants("priority", "unicode"),
    ultrafast: createBadgeVariants("ultrafast", "unicode"),
  },
};

interface CachedBadgeWidths {
  readonly wide: number;
  readonly compact: number;
  readonly narrow: number;
}

const badgeWidthCache = new WeakMap<SpeedBadgeVariants, CachedBadgeWidths>();

function getBadgeWidths(badge: SpeedBadgeVariants): CachedBadgeWidths {
  let widths = badgeWidthCache.get(badge);
  if (widths === undefined) {
    widths = {
      wide: visibleWidth(badge.wide),
      compact: visibleWidth(badge.compact),
      narrow: visibleWidth(badge.narrow),
    };
    badgeWidthCache.set(badge, widths);
  }
  return widths;
}

export function isNoColorEnv(): boolean {
  const value = process.env.NO_COLOR;
  return value !== undefined && value.length > 0;
}

export function normalizeIconStyle(value: unknown): SpeedIconStyle {
  return value === "unicode" ? "unicode" : DEFAULT_SPEED_ICON_STYLE;
}

export function getSpeedIcon(tier: ActiveServiceTier, style: SpeedIconStyle = DEFAULT_SPEED_ICON_STYLE): string {
  return ICON_GLYPHS[style][tier];
}

export function formatSpeedMenuLabel(
  tier: ServiceTier,
  active: boolean,
  style: SpeedIconStyle = DEFAULT_SPEED_ICON_STYLE,
): string {
  const mark = active ? "  ✓" : "";
  if (tier === "ultrafast") return `${ICON_GLYPHS[style].ultrafast} Ultrafast${mark}`;
  if (tier === "priority") return `${ICON_GLYPHS[style].priority} Fast${mark}`;
  return `Standard${mark}`;
}

export function getSpeedBadgeVariants(
  tier: ActiveServiceTier | undefined,
  style: SpeedIconStyle = DEFAULT_SPEED_ICON_STYLE,
): SpeedBadgeVariants | undefined {
  if (!tier) return undefined;
  return STATIC_BADGE_VARIANTS[style][tier];
}

/**
 * Paint a theme speed badge while strictly honoring NO_COLOR before touching Theme.fg(),
 * and closing foregrounds locally with `\x1b[39m` instead of bare `\x1b[0m`.
 */
export function paintThemedSpeedBadge(
  tier: ActiveServiceTier,
  variant: "wide" | "compact" | "narrow",
  theme: Theme,
  style: SpeedIconStyle = DEFAULT_SPEED_ICON_STYLE,
): string {
  const badge = STATIC_BADGE_VARIANTS[style][tier];
  const label = variant === "wide" ? badge.wideLabel : variant === "compact" ? badge.compactLabel : "";
  if (isNoColorEnv()) {
    return `${badge.icon}${label}`;
  }
  const boltFg = theme.getFgAnsi("warning");
  const textFg = theme.getFgAnsi("text");
  const paintedBolt = boltFg ? `${boltFg}${badge.icon}\x1b[39m` : badge.icon;
  if (!label) return paintedBolt;
  const paintedLabel = textFg ? `${textFg}${label}\x1b[39m` : label;
  return `${paintedBolt}${paintedLabel}`;
}

/**
 * Paint the Stock Pi status-line badge using terminal logical yellow (SGR 33) for the bolt
 * and terminal default foreground for the label, bypassing ANSI completely under NO_COLOR.
 * Returns undefined when the terminal is too narrow to keep the full icon intact even if
 * Stock Pi appends a 3-column `...` truncation suffix for trailing statuses.
 */
export function paintStockSpeedBadge(
  tier: ActiveServiceTier,
  columns: number | undefined,
  style: SpeedIconStyle = DEFAULT_SPEED_ICON_STYLE,
): string | undefined {
  const badge = STATIC_BADGE_VARIANTS[style][tier];
  const width = typeof columns === "number" && Number.isFinite(columns) && columns > 0 ? columns : 80;
  const minSafeWidth = getBadgeWidths(badge).narrow + 3;
  if (width < minSafeWidth) return undefined;
  const label = width >= 80 ? badge.wideLabel : width >= 48 ? badge.compactLabel : "";
  if (isNoColorEnv()) {
    return `${badge.icon}${label}`;
  }
  return `\x1b[33m${badge.icon}\x1b[39m${label}`;
}

/** Pick the widest badge variant whose visible width fits inside `maxWidth`, or undefined if even the icon does not fit. */
export function selectFittingSpeedVariant(
  badge: SpeedBadgeVariants,
  maxWidth: number,
): "wide" | "compact" | "narrow" | undefined {
  if (maxWidth <= 0) return undefined;
  const widths = getBadgeWidths(badge);
  if (widths.wide <= maxWidth) return "wide";
  if (widths.compact <= maxWidth) return "compact";
  if (widths.narrow <= maxWidth) return "narrow";
  return undefined;
}

/** Signature helper for footer theme caches that strictly avoids Theme calls under NO_COLOR. */
export function speedBadgePaintSignature(theme: Theme): string {
  if (isNoColorEnv()) return "nocolor";
  if (typeof theme.getFgAnsi !== "function") return "";
  return `${theme.getFgAnsi("warning")}\0${theme.getFgAnsi("text")}`;
}
