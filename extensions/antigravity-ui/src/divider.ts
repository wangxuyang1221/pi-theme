import type { ContextUsage } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  AG_PRISM,
  type AgPainter,
  type ColorMode,
  type RgbTuple,
  THINKING_LEVEL_ORDER,
  fitText,
  formatTokens,
  rgbFg,
  thinkingTokenOf,
} from "./palette.js";

/** Minimum breathing columns kept between draft text and right-anchored chrome before yielding. */
export const YIELD_GAP = 3;

const LOW_LEFT_PCT = 30;
const CRITICAL_LEFT_PCT = 10;
const DEFAULT_BORDER_RGB: RgbTuple = [60, 69, 85];
const HORIZON_TINT = 0.62;
const HORIZON_BEAD = "━";
const TRUECOLOR_FG_RE = /\x1b\[38;2;(\d+);(\d+);(\d+)m/;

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

function mixRgb(a: RgbTuple, b: RgbTuple, t: number): RgbTuple {
  const k = Math.max(0, Math.min(1, t));
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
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
    const rgb = mixRgb(PRISM_STOPS[idx]!, PRISM_STOPS[idx + 1]!, frac);
    cells.push(rgbFg(rgb, "─", mode, false));
  }
  if (prismRuleCache.size > 64) prismRuleCache.clear();
  prismRuleCache.set(key, cells);
  return cells;
}

export type RuleStyle = "normal" | "bash" | "prism";
export type ContextLeftState = "ok" | "low" | "critical" | "unknown";

export interface ContextLeft {
  readonly state: ContextLeftState;
  /** Whole-percent remaining (0..100); null when tokens are unknown (right after /compact). */
  readonly leftPct: number | null;
  /** Exact remaining fraction for bar geometry (0..1); null when unknown. */
  readonly leftFrac: number | null;
  readonly leftTokens: number | null;
}

/** Shared edge width used by all composer dividers and right-label geometry calculations. */
export function dividerEdgeWidth(width: number): number {
  return width >= 12 ? 2 : 1;
}

/** Column where a right-anchored divider label (including its leading space) starts. */
export function rightLabelStart(width: number, label: string): number {
  const edge = dividerEdgeWidth(width);
  return width - edge - 1 - visibleWidth(label) - 1;
}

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

interface DividerPlan {
  readonly left?: string;
  readonly right?: string;
  readonly leftWidth: number;
  readonly rightWidth: number;
  readonly edge: number;
  readonly ruleSpans: ReadonlyArray<readonly [start: number, end: number]>;
}

function planDividerLayout(
  width: number,
  left: readonly string[],
  right: readonly string[],
): DividerPlan {
  const edge = dividerEdgeWidth(width);
  const minMid = width >= 20 ? 3 : 1;

  const tryPair = (l?: string, r?: string): DividerPlan | undefined => {
    const lw = l ? visibleWidth(l) : 0;
    const rw = r ? visibleWidth(r) : 0;
    if (l && r) {
      const needed = edge + 1 + lw + 1 + minMid + 1 + rw + 1 + edge;
      if (needed > width) return undefined;
      const midStart = edge + 1 + lw + 1;
      const midEnd = width - edge - 1 - rw - 1;
      return {
        left: l,
        right: r,
        leftWidth: lw,
        rightWidth: rw,
        edge,
        ruleSpans: [[0, edge], [midStart, midEnd], [width - edge, width]],
      };
    }
    if (l) {
      const needed = edge + 1 + lw + 1 + edge;
      if (needed > width) return undefined;
      const tailStart = edge + 1 + lw + 1;
      return {
        left: l,
        leftWidth: lw,
        rightWidth: 0,
        edge,
        ruleSpans: [[0, edge], [tailStart, width]],
      };
    }
    if (r) {
      const needed = edge + 1 + rw + 1 + edge;
      if (needed > width) return undefined;
      const leadEnd = width - edge - 1 - rw - 1;
      return {
        right: r,
        leftWidth: 0,
        rightWidth: rw,
        edge,
        ruleSpans: [[0, leadEnd], [width - edge, width]],
      };
    }
    return { leftWidth: 0, rightWidth: 0, edge, ruleSpans: [[0, width]] };
  };

  if (left.length > 0 && right.length > 0) {
    for (const l of left) {
      for (const r of right) {
        const plan = tryPair(l, r);
        if (plan) return plan;
      }
    }
  }
  for (const l of left) {
    const plan = tryPair(l, undefined);
    if (plan) return plan;
  }
  for (const r of right) {
    const plan = tryPair(undefined, r);
    if (plan) return plan;
  }
  return { leftWidth: 0, rightWidth: 0, edge, ruleSpans: [[0, width]] };
}

function renderDividerPlan(
  width: number,
  plan: DividerPlan,
  rule: (start: number, count: number) => string,
): string {
  const { left, right, leftWidth, rightWidth, edge } = plan;
  if (left && right) {
    const midStart = edge + 1 + leftWidth + 1;
    const mid = width - edge - 1 - leftWidth - 1 - 1 - rightWidth - 1 - edge;
    return `${rule(0, edge)} ${left} ${rule(midStart, mid)} ${right} ${rule(width - edge, edge)}`;
  }
  if (left) {
    const tailStart = edge + 1 + leftWidth + 1;
    return `${rule(0, edge)} ${left} ${rule(tailStart, width - tailStart)}`;
  }
  if (right) {
    const lead = width - edge - 1 - rightWidth - 1;
    return `${rule(0, lead)} ${right} ${rule(width - edge, edge)}`;
  }
  return fitText(rule(0, width), width);
}

/**
 * Render an exact-width divider with embedded left and right status badges.
 * Degrades right candidates before left candidates so critical left state (shell/scroll)
 * survives even at narrow widths.
 */
export function composeDivider(input: DividerInput): string {
  const { width, left, right, ruleStyle, paint } = input;
  if (width <= 0) return "";
  const rule = (start: number, count: number): string => paintRuleSlice(paint, ruleStyle, width, start, count);
  const plan = planDividerLayout(width, left, right);
  return renderDividerPlan(width, plan, rule);
}

/** Build the 6-cell thinking meter (`▰▰▰▰▱▱`), or undefined for unknown custom level names. */
export function compactThinkingMeter(paint: AgPainter, level: string): string | undefined {
  const normalized = level.trim() || "off";
  const levelIdx = THINKING_LEVEL_ORDER.indexOf(normalized as typeof THINKING_LEVEL_ORDER[number]);
  const filled = normalized === "off" ? 0 : levelIdx >= 0 ? levelIdx + 1 : -1;
  if (filled < 0) return undefined;

  let meter = "";
  for (let i = 0; i < THINKING_LEVEL_ORDER.length; i++) {
    if (i < filled) {
      meter += paint.fg(thinkingTokenOf(THINKING_LEVEL_ORDER[i]!), "▰");
    } else {
      meter += paint.fg("borderMuted", "▱");
    }
  }
  return meter;
}

/** Build wide -> narrow variants for the top-divider thinking meter (`thinking ▰▰▰▰▱▱ high`). */
export function thinkingLabelVariants(paint: AgPainter, level: string): string[] {
  const normalized = level.trim() || "off";
  const wordToken = normalized === "off" ? "dim" : thinkingTokenOf(normalized);
  const word = paint.fg(wordToken, normalized);
  const meter = compactThinkingMeter(paint, normalized);

  if (!meter) {
    return [word];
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

/** Derive remaining-context metrics from Pi's `ContextUsage`. */
export function readContextLeft(usage: ContextUsage | undefined): ContextLeft | undefined {
  if (!usage || !(usage.contextWindow > 0)) return undefined;
  const contextWindow = usage.contextWindow;
  if (usage.tokens === null || usage.percent === null || !Number.isFinite(usage.percent)) {
    return { state: "unknown", leftPct: null, leftFrac: null, leftTokens: null };
  }

  const usedPct = Math.max(0, Math.min(100, usage.percent));
  const leftFrac = 1 - usedPct / 100;
  let leftPct = Math.round(100 - usedPct);
  // Never claim 100% left once tokens are used, nor 0% left while tokens remain.
  if (usage.tokens > 0 && leftPct >= 100) leftPct = 99;
  if (usage.tokens < contextWindow && leftPct <= 0) leftPct = 1;

  const state: ContextLeftState = leftPct <= CRITICAL_LEFT_PCT
    ? "critical"
    : leftPct <= LOW_LEFT_PCT
      ? "low"
      : "ok";

  return {
    state,
    leftPct,
    leftFrac,
    leftTokens: Math.max(0, contextWindow - usage.tokens),
  };
}

function resolveBorderRgb(paint: AgPainter): RgbTuple {
  if (paint.noColor || typeof paint.theme.getFgAnsi !== "function") return DEFAULT_BORDER_RGB;
  const ansi = paint.theme.getFgAnsi("border");
  const match = TRUECOLOR_FG_RE.exec(ansi);
  if (!match) return DEFAULT_BORDER_RGB;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function horizonRampOf(state: ContextLeftState): { from: RgbTuple; to: RgbTuple } {
  if (state === "critical") return { from: AG_PRISM.orangeCoral, to: AG_PRISM.coral };
  if (state === "low") return { from: AG_PRISM.gold, to: AG_PRISM.tangerine };
  return { from: AG_PRISM.sky, to: AG_PRISM.mint };
}

function dialGlyphOf(leftPct: number): string {
  if (leftPct >= 88) return "●";
  if (leftPct >= 63) return "◕";
  if (leftPct >= 38) return "◑";
  if (leftPct >= 13) return "◔";
  return "○";
}

/** Paint a token count like `68k` with muted digits and a dimmed unit suffix (`k`/`M`). */
function paintTokenCount(paint: AgPainter, count: number): string {
  const raw = formatTokens(count);
  const match = /^([0-9.]+)([a-zA-Z]+)$/.exec(raw);
  if (!match) return paint.fg("muted", raw);
  return `${paint.fg("muted", match[1]!)}${paint.fg("dim", match[2]!)}`;
}

function resolveVisibleBeadCol(
  rawBead: number,
  ruleSpans: ReadonlyArray<readonly [start: number, end: number]>,
): number {
  let bestCol = -1;
  let bestDist = Infinity;
  for (const [start, end] of ruleSpans) {
    if (start >= end) continue;
    const candidate = Math.max(start, Math.min(end - 1, rawBead));
    const dist = Math.abs(candidate - rawBead);
    if (dist < bestDist || (dist === bestDist && candidate <= rawBead)) {
      bestDist = dist;
      bestCol = candidate;
    }
  }
  return bestCol;
}

function buildHorizonRuleCells(
  paint: AgPainter,
  width: number,
  model: ContextLeft,
  bashMode: boolean,
  ruleSpans: ReadonlyArray<readonly [start: number, end: number]>,
): readonly string[] {
  const cells: string[] = [];
  if (model.leftFrac === null) {
    const dashed = paint.fg(bashMode ? "bashMode" : "borderMuted", "╌");
    for (let i = 0; i < width; i++) cells.push(dashed);
    return cells;
  }

  let lit = Math.round(width * model.leftFrac);
  if (model.leftFrac > 0 && lit === 0) lit = 1;
  const beadCol = lit > 0 && lit < width ? resolveVisibleBeadCol(lit - 1, ruleSpans) : -1;
  const ramp = horizonRampOf(model.state);
  const borderRgb = resolveBorderRgb(paint);
  const unlitCell = paint.noColor ? "─" : paint.fg("borderMuted", "─");

  for (let i = 0; i < width; i++) {
    if (i === beadCol) {
      if (paint.noColor) {
        cells.push(HORIZON_BEAD);
      } else if (bashMode) {
        cells.push(paint.fg("bashMode", HORIZON_BEAD));
      } else {
        const t = lit <= 1 ? 1 : Math.min(1, i / (lit - 1));
        cells.push(paint.rgb(mixRgb(ramp.from, ramp.to, t), HORIZON_BEAD));
      }
      continue;
    }
    if (i >= lit) {
      cells.push(unlitCell);
      continue;
    }
    if (paint.noColor) {
      cells.push(HORIZON_BEAD);
      continue;
    }
    if (bashMode) {
      cells.push(paint.fg("bashMode", "─"));
      continue;
    }
    const hue = mixRgb(ramp.from, ramp.to, lit <= 1 ? 1 : i / (lit - 1));
    cells.push(paint.rgb(mixRgb(borderRgb, hue, HORIZON_TINT), "─"));
  }
  return cells;
}

/** Build full and yielded variants for the Horizon + Dial context-left indicator (`◔ 25% · 68k`). */
export function contextDialLabelVariants(
  paint: AgPainter,
  model: ContextLeft,
): { readonly full: readonly string[]; readonly yielded: readonly string[] } {
  if (model.leftPct === null) {
    const dial = paint.fg("muted", "◌");
    return {
      full: [
        `${dial} ${paint.fg("dim", "compacted · ")}${paint.fg("muted", "—")}`,
        `${dial} ${paint.fg("muted", "—")}`,
        dial,
      ],
      yielded: [dial],
    };
  }

  const ramp = horizonRampOf(model.state);
  const glyph = dialGlyphOf(model.leftPct);
  const dial = paint.noColor
    ? glyph
    : model.state === "ok"
      ? paint.rgb(model.leftPct >= 63 ? AG_PRISM.mint : AG_PRISM.sky, glyph)
      : paint.rgb(ramp.to, glyph);

  const pctText = `${model.leftPct}%`;
  const pct = model.state === "critical"
    ? paint.bold(paint.rgb(AG_PRISM.coral, pctText))
    : model.state === "low"
      ? paint.bold(paint.rgb(AG_PRISM.gold, pctText))
      : paint.bold(paint.fg("text", pctText));

  const tok = paintTokenCount(paint, model.leftTokens ?? 0);
  const sep = paint.fg("dim", " · ");

  return {
    full: [`${dial} ${pct}${sep}${tok}`, `${dial} ${pct}`, dial],
    yielded: model.state === "ok" ? [dial] : [`${dial} ${pct}`, pct],
  };
}

export interface HorizonBottomDividerInput {
  readonly width: number;
  readonly left: readonly string[];
  readonly usage: ContextUsage | undefined;
  readonly bashMode: boolean;
  readonly lastRowEnd: number;
  readonly empty: boolean;
  readonly paint: AgPainter;
}

/**
 * Render the bottom divider with the Horizon remaining-context rail and Dial readout.
 * Yields to `[dial]` when a healthy draft approaches the readout, while retaining `dial + pct`
 * at low (<=30%) and critical (<=10%) remaining context.
 */
export function renderHorizonBottomDivider(input: HorizonBottomDividerInput): string {
  const { width, left, usage, bashMode, lastRowEnd, empty, paint } = input;
  const model = readContextLeft(usage);
  if (!model) {
    return composeDivider({
      width,
      left,
      right: [],
      ruleStyle: bashMode ? "bash" : "normal",
      paint,
    });
  }

  const { full, yielded } = contextDialLabelVariants(paint, model);
  const crowded = !empty && full.length > 0 && lastRowEnd > rightLabelStart(width, full[0]!) - YIELD_GAP;
  const plan = planDividerLayout(width, left, crowded ? yielded : full);
  const cells = buildHorizonRuleCells(paint, width, model, bashMode, plan.ruleSpans);

  return renderDividerPlan(width, plan, (start, count) => {
    let out = "";
    for (let i = 0; i < count; i++) out += cells[start + i] ?? "─";
    return out;
  });
}
