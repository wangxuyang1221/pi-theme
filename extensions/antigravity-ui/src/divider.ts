import type { ContextUsage } from "@earendil-works/pi-coding-agent";
import { measureVisibleWidth } from "../../../shared/ui/layout.js";
import {
  AG_PRISM,
  type AgPainter,
  type ColorMode,
  type RgbTuple,
  THINKING_LEVEL_ORDER,
  fitTextNoColor,
  formatTokens,
  rgbFg,
  thinkingTokenOf,
} from "./palette.js";

const PRISM_STOPS: readonly RgbTuple[] = [
  AG_PRISM.sky,
  AG_PRISM.mint,
  AG_PRISM.leaf,
  AG_PRISM.gold,
  AG_PRISM.tangerine,
  AG_PRISM.coral,
  AG_PRISM.violet,
  AG_PRISM.googleBlue,
];

const prismRuleCache = new Map<string, string[]>();

function interpolateRgb(a: RgbTuple, b: RgbTuple, t: number): RgbTuple {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

function getPrismCells(width: number, mode: ColorMode): readonly string[] {
  const key = `${width}:${mode}`;
  const hit = prismRuleCache.get(key);
  if (hit) return hit;

  const cells: string[] = [];
  const denom = Math.max(1, width - 1);
  const segCount = PRISM_STOPS.length - 1;
  for (let i = 0; i < width; i++) {
    const pos = (i / denom) * segCount;
    const idx = Math.min(segCount - 1, Math.floor(pos));
    const frac = pos - idx;
    const rgb = interpolateRgb(PRISM_STOPS[idx]!, PRISM_STOPS[idx + 1]!, frac);
    cells.push(rgbFg(rgb, "─", mode, false));
  }
  if (prismRuleCache.size > 64) prismRuleCache.clear();
  prismRuleCache.set(key, cells);
  return cells;
}

export type RuleStyle = "normal" | "bash" | "prism";

function paintRuleSlice(
  paint: AgPainter,
  style: RuleStyle,
  totalWidth: number,
  startCol: number,
  count: number,
): string {
  if (count <= 0) return "";
  if (paint.noColor) return "─".repeat(count);
  if (style === "prism") {
    const cells = getPrismCells(totalWidth, paint.colorMode);
    return cells.slice(startCol, startCol + count).join("");
  }
  const token = style === "bash" ? "bashMode" : "border";
  return paint.fg(token, "─".repeat(count));
}

export interface DividerInput {
  readonly width: number;
  readonly left: readonly string[];
  readonly right: readonly string[];
  readonly ruleStyle: RuleStyle;
  readonly paint: AgPainter;
}

/**
 * Render an exact-width `─` divider with embedded left and right status badges.
 * Degrades right candidates before left candidates so critical left state (shell/scroll)
 * survives even at narrow widths.
 */
export function composeDivider(input: DividerInput): string {
  const { width, left, right, ruleStyle, paint } = input;
  if (width <= 0) return "";

  const leftLen = left.length;
  const rightLen = right.length;
  if (leftLen === 0 && rightLen === 0) {
    return paintRuleSlice(paint, ruleStyle, width, 0, width);
  }

  const edge = width >= 12 ? 2 : 1;
  const minMid = width >= 20 ? 3 : 1;
  const rule = (start: number, count: number) => paintRuleSlice(paint, ruleStyle, width, start, count);

  const leftWidths = new Array<number>(leftLen);
  for (let i = 0; i < leftLen; i++) {
    const l = left[i]!;
    leftWidths[i] = l ? measureVisibleWidth(l) : 0;
  }
  const rightWidths = new Array<number>(rightLen);
  for (let i = 0; i < rightLen; i++) {
    const r = right[i]!;
    rightWidths[i] = r ? measureVisibleWidth(r) : 0;
  }

  const pairOverhead = edge * 2 + 4;
  if (leftLen > 0 && rightLen > 0) {
    const minPairNeeded = pairOverhead + minMid;
    for (let i = 0; i < leftLen; i++) {
      const l = left[i]!;
      const lw = leftWidths[i]!;
      if (!l) {
        for (let j = 0; j < rightLen; j++) {
          const r = right[j]!;
          const rw = rightWidths[j]!;
          if (r && edge * 2 + 2 + rw <= width) {
            const lead = width - edge - 1 - rw - 1;
            return `${rule(0, lead)} ${r} ${rule(width - edge, edge)}`;
          }
          if (!r) return rule(0, width);
        }
        continue;
      }
      for (let j = 0; j < rightLen; j++) {
        const r = right[j]!;
        const rw = rightWidths[j]!;
        if (r) {
          if (minPairNeeded + lw + rw <= width) {
            const mid = width - pairOverhead - lw - rw;
            const midStart = edge + 1 + lw + 1;
            const rightStart = midStart + mid + 1 + rw + 1;
            return `${rule(0, edge)} ${l} ${rule(midStart, mid)} ${r} ${rule(rightStart, edge)}`;
          }
        } else if (edge * 2 + 2 + lw <= width) {
          const tail = width - edge - 1 - lw - 1;
          return `${rule(0, edge)} ${l} ${rule(edge + 1 + lw + 1, tail)}`;
        }
      }
    }
  }

  const singleOverhead = edge * 2 + 2;
  for (let i = 0; i < leftLen; i++) {
    const l = left[i]!;
    const lw = leftWidths[i]!;
    if (!l) return rule(0, width);
    if (singleOverhead + lw <= width) {
      const tail = width - edge - 1 - lw - 1;
      return `${rule(0, edge)} ${l} ${rule(edge + 1 + lw + 1, tail)}`;
    }
  }
  for (let j = 0; j < rightLen; j++) {
    const r = right[j]!;
    const rw = rightWidths[j]!;
    if (!r) return rule(0, width);
    if (singleOverhead + rw <= width) {
      const lead = width - edge - 1 - rw - 1;
      return `${rule(0, lead)} ${r} ${rule(width - edge, edge)}`;
    }
  }
  return fitTextNoColor(rule(0, width), width, paint.noColor);
}

/** Build wide -> narrow variants for the top-divider thinking meter (`thinking ▰▰▰▰▱▱ high`). */
export function thinkingLabelVariants(paint: AgPainter, level: string): string[] {
  const normalized = level.trim() || "off";
  const levelIdx = THINKING_LEVEL_ORDER.indexOf(normalized as typeof THINKING_LEVEL_ORDER[number]);
  const filled = normalized === "off" ? 0 : levelIdx >= 0 ? levelIdx + 1 : -1;
  const wordToken = normalized === "off" ? "dim" : thinkingTokenOf(normalized);
  const word = paint.fg(wordToken, normalized);

  if (filled < 0) {
    return [word];
  }

  let meter = "";
  for (let i = 0; i < THINKING_LEVEL_ORDER.length; i++) {
    if (i < filled) {
      const cellToken = thinkingTokenOf(THINKING_LEVEL_ORDER[i]!);
      meter += paint.fg(cellToken, "▰");
    } else {
      meter += paint.fg("borderMuted", "▱");
    }
  }

  return [
    `${paint.fg("dim", "thinking")} ${meter} ${word}`,
    `${meter} ${word}`,
    word,
  ];
}

/**
 * Build wide -> narrow variants for top-divider left state: coexisting shell + scroll,
 * scroll only, or shell (`!` / `!!`) only.
 */
export function topLeftLabelVariants(
  paint: AgPainter,
  options: { hiddenAbove: number; bashMode: boolean; noContextBash: boolean },
): string[] {
  const { hiddenAbove, bashMode, noContextBash } = options;
  const tag = noContextBash ? "!!" : "!";
  const paintShell = (text: string) => paint.bold(paint.fg("bashMode", text));
  const paintScroll = (text: string) => paint.fg("muted", text);

  if (bashMode && hiddenAbove > 0) {
    const sep = paint.fg("dim", " · ");
    return [
      `${paintShell(`${tag} shell`)}${sep}${paintScroll(`↑ ${hiddenAbove}`)}`,
      `${paintShell(tag)}${sep}${paintScroll(`↑ ${hiddenAbove}`)}`,
      paintShell(tag),
    ];
  }
  if (hiddenAbove > 0) {
    return [
      paintScroll(`↑ ${hiddenAbove} more`),
      paintScroll(`↑ ${hiddenAbove}`),
    ];
  }
  if (bashMode) {
    if (noContextBash) {
      return [
        paintShell("!! shell · no context"),
        paintShell("!! shell"),
        paintShell("!!"),
      ];
    }
    return [
      paintShell("! shell"),
      paintShell("!"),
    ];
  }
  return [];
}

/** Build wide -> narrow variants for bottom-divider context usage (`ctx 84.2k/200k · 42%`). */
export function contextLabelVariants(
  paint: AgPainter,
  usage: ContextUsage | undefined,
): string[] {
  if (!usage) return [];
  const ctxPrefix = paint.fg("dim", "ctx");
  const pct = usage.percent !== null && Number.isFinite(usage.percent)
    ? Math.max(0, Math.min(100, Math.round(usage.percent)))
    : null;
  const pctToken = pct === null ? "muted" : pct >= 90 ? "error" : pct >= 70 ? "warning" : "muted";
  const pctText = pct !== null ? paint.fg(pctToken, `${pct}%`) : undefined;

  if (usage.tokens === null) {
    const windowStr = usage.contextWindow > 0 ? formatTokens(usage.contextWindow) : "";
    const wide = windowStr
      ? `${ctxPrefix} ${paint.fg("muted", `—/${windowStr}`)}`
      : `${ctxPrefix} ${paint.fg("muted", "—")}`;
    return [
      wide,
      `${ctxPrefix} ${paint.fg("muted", "—")}`,
      paint.fg("muted", "—"),
    ];
  }

  const usedStr = formatTokens(usage.tokens);
  const windowStr = usage.contextWindow > 0 ? formatTokens(usage.contextWindow) : "";
  const ratioText = windowStr
    ? paint.fg(pctToken, `${usedStr}/${windowStr}`)
    : paint.fg(pctToken, usedStr);

  if (pctText) {
    return [
      `${ctxPrefix} ${ratioText}${paint.fg("dim", " · ")}${pctText}`,
      `${ctxPrefix} ${pctText}`,
      pctText,
    ];
  }
  return [
    `${ctxPrefix} ${ratioText}`,
    ratioText,
  ];
}
