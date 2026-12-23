import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  foregroundAnsi,
  rgbColor,
  stripTerminalSequences,
  visibleWidth,
  type AutocompleteItem,
  type Component,
} from "@earendil-works/pi-tui";
import { formatHomePath, middleEllipsis, normalizeWidth } from "../../../shared/ui/layout.js";
import type { GuardedAutocompleteView } from "../../../shared/ui/profile-editor.js";
import type {
  ComposerStyle,
  MentionPaintSpec,
  MentionSpan,
  MentionSpanContext,
  PaintSpan,
  TranscriptSkillSummary,
} from "../../../shared/ui/skill-mentions.js";
import {
  agPaint,
  colorModeOf,
  fitText,
  isNoColor,
  rgbFg,
  type ColorMode,
  type RgbTuple,
} from "./palette.js";

// Editor canvas background used to soften Prism Thread meter fills into the dark surface.
const CANVAS_RGB: RgbTuple = [18, 21, 27];            // #12151b

// Prism Thread refraction stops for dropdown and Loaded card underlines and byte meters.
const PRISM_COOL: readonly RgbTuple[] = [
  [120, 196, 250],  // #78c4fa
  [66, 133, 244],   // #4285f4
  [124, 116, 228],  // #7c74e4
  [178, 142, 232],  // #b28ee8
];
const PRISM_WARM: readonly RgbTuple[] = [
  [234, 198, 88],   // #eac658
  [242, 146, 46],   // #f2922e
  [236, 104, 84],   // #ec6854
];

// Prism Thread token & meter tones.
const PRISM_MENU_SELECTED_FG: RgbTuple = [245, 247, 250];  // #f5f7fa
const PRISM_CARD_NAME_FG: RgbTuple = [219, 230, 248];      // #dbe6f8
const PRISM_SEP_FG: RgbTuple = [102, 115, 138];            // #66738a
const METER_TRACK_RGB: RgbTuple = [44, 51, 62];            // #2c333e

// Prism Thread dropdown row & footer tones.
const MENU_UNSELECTED_NAME_FG: RgbTuple = [138, 149, 165]; // #8a95a5
const MENU_SELECTED_DESC_FG: RgbTuple = [202, 211, 222];   // #cad3de
const MENU_UNSELECTED_DESC_FG: RgbTuple = [110, 122, 138]; // #6e7a8a
const MENU_UNSELECTED_SCOPE_FG: RgbTuple = [79, 90, 107];  // #4f5a6b
const MENU_COUNT_CUR_FG: RgbTuple = [154, 164, 178];       // #9aa4b2
const MENU_KEY_FG: RgbTuple = [125, 136, 153];             // #7d8899
const MENU_HINT_FG: RgbTuple = [77, 88, 106];              // #4d586a

// Scope badge tints on the selected dropdown row.
const SCOPE_MINT_FG: RgbTuple = [109, 198, 148];           // #6dc694
const SCOPE_SKY_FG: RgbTuple = [103, 185, 244];            // #67b9f4
const SCOPE_AMBER_FG: RgbTuple = [242, 184, 75];           // #f2b84b
const SCOPE_VIOLET_FG: RgbTuple = [168, 146, 227];         // #a892e3

// Quiet, low-contrast tones for the below-editor receipt so it stays subordinate to the draft.
const BAR_LEAD_FG: RgbTuple = [66, 76, 96];                // #424c60
const BAR_LABEL_FG: RgbTuple = [70, 80, 97];               // #465061
const BAR_NAME_FG: RgbTuple = [92, 103, 121];              // #5c6779
const BAR_MANUAL_FG: RgbTuple = [122, 106, 78];            // #7a6a4e
const BAR_SEP_FG: RgbTuple = [46, 53, 66];                 // #2e3542

// Editor skill token tones (soft ice italic + neutral slate gray underline).
const PUNCT_DIM_FG: RgbTuple = [96, 108, 124];             // #606c7c
const SOFT_ICE_FG: RgbTuple = [200, 220, 248];             // #c8dcf8
const EDITOR_GRAY_UL: RgbTuple = [94, 106, 122];           // #5e6a7a

// Sent Razor Strip (#232934 surface) calibrated tones.
const SENT_ICE_FG: RgbTuple = [208, 226, 251];             // #d0e2fb
const SENT_PUNCT_FG: RgbTuple = [110, 124, 144];           // #6e7c90
const SENT_GRAY_UL: RgbTuple = [118, 132, 152];            // #768498

const METER_CELLS = 6;

function fgSeq(rgb: RgbTuple, mode: ColorMode): string {
  return foregroundAnsi(rgbColor(rgb[0], rgb[1], rgb[2]), mode);
}

function underlineColorSeq(rgb: RgbTuple, mode: ColorMode): string {
  if (mode === "256color") return "";
  return `\x1b[58;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
}

function isSeparatorChar(ch: string): boolean {
  return ch === "-" || ch === "_" || ch === ".";
}

function mixRgb(a: RgbTuple, b: RgbTuple, t: number): RgbTuple {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

function gradientAt(stops: readonly RgbTuple[], t: number): RgbTuple {
  if (stops.length === 1) return stops[0]!;
  const clamped = Math.min(1, Math.max(0, t));
  const scaled = clamped * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  return mixRgb(stops[idx]!, stops[idx + 1]!, scaled - idx);
}

function padTo(styled: string, width: number): string {
  return styled + " ".repeat(Math.max(0, width - visibleWidth(styled)));
}

/**
 * Truncate plain text to `width` columns with an ellipsis while stripping any `\x1b[0m`
 * resets injected by `fitToWidth`/`truncateToWidth`, so downstream per-character or
 * wrapped foreground styling never splits CSI sequences or loses color on the ellipsis.
 */
function fitPlainText(text: string, width: number): string {
  return stripTerminalSequences(fitText(text, width, { ellipsis: "…" }));
}

function renderPrismToken(
  text: string,
  options: {
    readonly manualOnly: boolean;
    readonly surface: "menu" | "card";
    readonly mode: ColorMode;
    readonly noColor: boolean;
  },
): string {
  const plain = stripTerminalSequences(text);
  if (!plain || options.noColor) return plain;
  const stops = options.manualOnly ? PRISM_WARM : PRISM_COOL;
  const baseFg = options.surface === "menu" ? PRISM_MENU_SELECTED_FG : PRISM_CARD_NAME_FG;
  const chars = [...plain];
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const t = chars.length <= 1 ? 0 : i / (chars.length - 1);
    const fg = fgSeq(isSeparatorChar(ch) ? PRISM_SEP_FG : baseFg, options.mode);
    const ul = underlineColorSeq(gradientAt(stops, t), options.mode);
    const ulOff = ul ? "\x1b[59m\x1b[24m" : "\x1b[24m";
    out += `${fg}\x1b[4m${ul}${ch}${ulOff}\x1b[39m`;
  }
  return out;
}

/**
 * Paint a committed `$skill` mention inside the Antigravity editor with exact 1:1 column preservation:
 * the leading `$` is visually replaced with a transparent space outside fake-cursor markers (revealing
 * literal `$` when the cursor lands on it), while the name renders in soft ice italic with dimmed
 * separators and a neutral gray underline.
 */
export function resolveAntigravityMentionSpans(ctx: MentionSpanContext): readonly PaintSpan[] | undefined {
  if (isNoColor() || ctx.style.paint === "none") return undefined;
  const { theme, style, rawText } = ctx;
  if (!rawText) return undefined;

  const mode = colorModeOf(theme);
  const chipBg = style.paint === "chip" ? theme.getBgAnsi("selectedBg") : "";
  const bgClose = chipBg ? "\x1b[49m" : "";
  const spans: PaintSpan[] = [];

  const sigilWidth = Math.max(1, visibleWidth(rawText[0]!));
  spans.push({
    start: 0,
    end: 1,
    open: chipBg ? `\x1b[39m${chipBg}` : "\x1b[39m",
    close: `\x1b[39m${bgClose}`,
    replaceText: " ".repeat(sigilWidth),
  });

  const ulColor = underlineColorSeq(EDITOR_GRAY_UL, mode);
  const textOpen = fgSeq(SOFT_ICE_FG, mode);
  const punctOpen = fgSeq(PUNCT_DIM_FG, mode);

  for (let i = 1; i < rawText.length; i++) {
    const ch = rawText[i]!;
    const isSep = isSeparatorChar(ch);
    const charFg = isSep ? punctOpen : textOpen;
    const italicOn = isSep ? "" : "\x1b[3m";
    const italicOff = isSep ? "" : "\x1b[23m";
    spans.push({
      start: i,
      end: i + 1,
      open: `${italicOn}${charFg}${chipBg}\x1b[4m${ulColor}`,
      close: `\x1b[59m\x1b[24m${italicOff}\x1b[39m${bgClose}`,
    });
  }
  return spans;
}

/** Paint spec for an active in-progress `$query` while skill autocomplete is open. */
export function resolveAntigravityActiveTriggerPaint(theme: Theme, style: ComposerStyle): MentionPaintSpec | undefined {
  if (isNoColor() || style.paint === "none") return undefined;
  const mode = colorModeOf(theme);
  const ulColor = underlineColorSeq(EDITOR_GRAY_UL, mode);
  return {
    sigil: { open: theme.getFgAnsi("dim"), close: "\x1b[39m" },
    name: {
      open: `\x1b[3m${theme.getFgAnsi("muted")}\x1b[4m${ulColor}`,
      close: "\x1b[59m\x1b[24m\x1b[23m\x1b[39m",
    },
  };
}

/**
 * Format a resolved `$skill` mention for Antigravity's sent user-message Razor Strip (`#232934` surface):
 * removes the `$` sigil and applies soft ice italic with dimmed separators and a neutral gray underline.
 * Wraps the ANSI token in CommonMark backticks so Pi's Markdown parser never triggers LaTeX or `_`
 * emphasis, then restores `userMessageText` immediately after the closing backtick.
 */
export function formatAntigravitySentUserMention(
  mention: { rawText: string; name: string; manualOnly: boolean },
  theme: Theme | undefined,
): string | undefined {
  if (!theme || isNoColor()) return undefined;
  const mode = colorModeOf(theme);
  const ulColor = underlineColorSeq(SENT_GRAY_UL, mode);
  const textFg = fgSeq(SENT_ICE_FG, mode);
  const punctFg = fgSeq(SENT_PUNCT_FG, mode);
  const userTextFg = theme.getFgAnsi("userMessageText");

  let inner = "";
  for (const ch of mention.name) {
    const isSep = isSeparatorChar(ch);
    const fg = isSep ? punctFg : textFg;
    const italicOn = isSep ? "" : "\x1b[3m";
    const italicOff = isSep ? "" : "\x1b[23m";
    inner += `${italicOn}${fg}\x1b[4m${ulColor}${ch}\x1b[59m\x1b[24m${italicOff}\x1b[39m`;
  }

  return `\`${inner}\`${userTextFg}`;
}

interface ParsedSkillItem {
  readonly bareName: string;
  readonly scope: string;
  readonly manual: boolean;
  readonly inUse: boolean;
  readonly description: string;
}

function parseSkillItem(item: AutocompleteItem): ParsedSkillItem {
  const rawName = item.label || item.value;
  const bareName = rawName.startsWith("$") ? rawName.slice(1) : rawName;
  const rawDesc = (item.description ?? "").replace(/[\r\n]+/g, " ").trim();

  let scope = "";
  let manual = false;
  let inUse = false;
  let rest = rawDesc;

  const bracket = /^\[([^\]]+)\]\s*(.*)$/.exec(rest);
  if (bracket) {
    scope = bracket[1]!.trim();
    rest = bracket[2]!;
  }

  while (true) {
    const tagMatch = /^·\s*(manual|\(in use\))(?:\s+(.*)|$)/.exec(rest);
    if (!tagMatch) break;
    if (tagMatch[1] === "manual") manual = true;
    else inUse = true;
    rest = tagMatch[2] ?? "";
  }

  return { bareName, scope, manual, inUse, description: rest };
}

export interface RenderedSkillMenu {
  readonly lines: string[];
  readonly itemCount: number;
}

function isSkillAutocomplete(view: GuardedAutocompleteView): boolean {
  return (
    view.prefix.startsWith("$")
    || view.prefix.startsWith("＄")
    || view.prefix.startsWith("￥")
  );
}

function scopeTint(it: ParsedSkillItem): RgbTuple {
  if (it.inUse) return SCOPE_MINT_FG;
  if (it.manual) return SCOPE_AMBER_FG;
  if (it.scope === "project") return SCOPE_MINT_FG;
  if (it.scope === "user") return SCOPE_SKY_FG;
  return SCOPE_VIOLET_FG;
}

function scopeWord(it: ParsedSkillItem): string {
  if (it.inUse) return "in use";
  if (it.manual) return "manual";
  return it.scope || "skill";
}

function renderKeyHints(
  paint: ReturnType<typeof agPaint>,
  width: number,
  pairs: readonly (readonly [string, string])[],
): string {
  const used = width >= 60 ? pairs : pairs.slice(1);
  return used
    .map(([key, word]) => `${paint.rgb(MENU_KEY_FG, key)} ${paint.rgb(MENU_HINT_FG, word)}`)
    .join("   ");
}

/**
 * Render the Prism Thread skill autocomplete dropdown aligned to Antigravity's `>` prompt axis.
 * Returns `undefined` for non-skill menus (`/` commands, `@` files) so host rows render unchanged.
 */
export function renderAntigravitySkillDropdown(
  view: GuardedAutocompleteView,
  width: number,
  theme: Theme,
): RenderedSkillMenu | undefined {
  if (!isSkillAutocomplete(view)) return undefined;
  const safeWidth = normalizeWidth(width);
  if (safeWidth < 20) return undefined;

  const paint = agPaint(theme);
  const mode = paint.colorMode;
  const noColor = paint.noColor;
  const items = view.items.slice(view.startIndex, view.endIndex).map(parseSkillItem);
  const widestName = items.reduce((max, it) => Math.max(max, visibleWidth(it.bareName)), 0);
  const nameColW = Math.min(Math.max(12, widestName), Math.max(12, Math.min(24, Math.floor(safeWidth * 0.3))));
  const showScope = safeWidth >= 54;
  const scopeColW = showScope ? 8 : 0;

  const lines: string[] = [];
  items.forEach((it, idx) => {
    const selected = view.startIndex + idx === view.selectedIndex;
    const rail = selected ? paint.fg("borderAccent", "▎") : " ";
    const clippedName = fitPlainText(it.bareName, nameColW);
    const nameStyled = selected
      ? renderPrismToken(clippedName, { manualOnly: it.manual, surface: "menu", mode, noColor })
      : paint.rgb(MENU_UNSELECTED_NAME_FG, clippedName);
    const lead = ` ${rail} ${padTo(nameStyled, nameColW)}  `;
    const descRoom = safeWidth - visibleWidth(lead) - (showScope ? scopeColW + 2 : 0) - 2;
    const desc = descRoom >= 8 && it.description
      ? paint.rgb(
        selected ? MENU_SELECTED_DESC_FG : MENU_UNSELECTED_DESC_FG,
        fitPlainText(it.description, descRoom),
      )
      : "";
    let row = `${lead}${desc}`;
    if (showScope) {
      const word = fitPlainText(scopeWord(it), scopeColW);
      const scope = paint.rgb(selected ? scopeTint(it) : MENU_UNSELECTED_SCOPE_FG, word);
      row = `${padTo(row, safeWidth - 2 - visibleWidth(word))}${scope}`;
    }
    lines.push(fitText(row, safeWidth, { pad: true }));
  });

  const count = `${paint.rgb(MENU_COUNT_CUR_FG, String(view.selectedIndex + 1))}${paint.rgb(MENU_HINT_FG, ` / ${view.items.length}`)}`;
  const hints = safeWidth >= 40
    ? `     ${renderKeyHints(paint, safeWidth, [["↑↓", "move"], ["tab", "insert"], ["esc", "close"]])}`
    : "";
  lines.push(fitText(`   ${count}${hints}`, safeWidth, { ellipsis: "…", pad: true }));

  return { lines, itemCount: items.length };
}

/** Render the quiet, subdued `·  will load` bar below the editor. */
export function renderAntigravityActiveSkillsBar(options: {
  theme: Theme;
  width: number;
  mentions: readonly MentionSpan[];
}): string[] {
  const { theme, width, mentions } = options;
  const safeWidth = normalizeWidth(width);
  if (safeWidth < 24 || mentions.length === 0) return [];
  const paint = agPaint(theme);
  // Two clear cells after the lead glyph keep narrow-bearing glyphs from crowding the label.
  const head = `${paint.rgb(BAR_LEAD_FG, "·")}  ${paint.rgb(BAR_LABEL_FG, "will load")}`;

  if (safeWidth < 48) {
    const count = paint.rgb(BAR_NAME_FG, `${mentions.length} skill${mentions.length > 1 ? "s" : ""}`);
    return [fitText(`   ${head}   ${count}`, safeWidth, { ellipsis: "…" })];
  }

  const sep = paint.rgb(BAR_SEP_FG, "  ·  ");
  const names = mentions
    .map((m) => (m.manualOnly
      ? paint.rgb(BAR_MANUAL_FG, `${m.name} (manual)`)
      : paint.rgb(BAR_NAME_FG, m.name)))
    .join(sep);
  return [fitText(`   ${head}   ${names}`, safeWidth, { ellipsis: "…" })];
}

function formatTranscriptStatus(
  paint: ReturnType<typeof agPaint>,
  skill: TranscriptSkillSummary,
  formatBytes: (bytes: number) => string,
): string {
  if (skill.status === "unreadable") return paint.fg("error", "✕ unreadable");
  if (skill.status === "omitted") return paint.fg("warning", `⚠ ${formatBytes(skill.bytes)}`);
  return paint.fg("dim", formatBytes(skill.bytes));
}

function renderBytesMeter(options: {
  readonly bytes: number;
  readonly maxBytes: number;
  readonly manualOnly: boolean;
  readonly unreadable: boolean;
  readonly mode: ColorMode;
  readonly noColor: boolean;
}): string {
  const effectiveBytes = options.unreadable ? 0 : Math.max(0, options.bytes);
  const filled = effectiveBytes <= 0
    ? 0
    : Math.max(1, Math.min(METER_CELLS, Math.round((effectiveBytes / Math.max(1, options.maxBytes)) * METER_CELLS)));

  if (options.noColor) {
    return `${"━".repeat(filled)}${"─".repeat(METER_CELLS - filled)}`;
  }

  const stops = options.manualOnly ? PRISM_WARM : PRISM_COOL;
  let out = "";
  for (let i = 0; i < METER_CELLS; i++) {
    out += i < filled
      ? rgbFg(mixRgb(gradientAt(stops, i / (METER_CELLS - 1)), CANVAS_RGB, 0.25), "━", options.mode, false)
      : rgbFg(METER_TRACK_RGB, "━", options.mode, false);
  }
  return out;
}

/**
 * Render the Prism Thread `• Loaded N skill(s)` activation transcript card with gradient-underlined
 * skill names, relative byte-size meters, and single-line middle-ellipsized paths on expand.
 */
export function renderAntigravityTranscriptCard(options: {
  theme: Theme;
  skills: readonly TranscriptSkillSummary[];
  expanded: boolean;
  expandHintText: string;
  totalBytes: number;
  formatBytes: (bytes: number) => string;
}): Component {
  return {
    render(width: number): string[] {
      const { theme, skills, expanded, expandHintText, formatBytes } = options;
      const safeWidth = normalizeWidth(width);
      if (safeWidth === 0) return [];

      const paint = agPaint(theme);
      const mode = paint.colorMode;
      const noColor = paint.noColor;
      const hint = expandHintText ? `  ${paint.fg("dim", expandHintText)}` : "";
      const countText = `Loaded ${skills.length} skill${skills.length > 1 ? "s" : ""}`;
      const head = ` ${paint.fg("accent", "•")} ${paint.bold(paint.fg("text", countText))}`;
      const renderName = (name: string, manualOnly: boolean) =>
        renderPrismToken(name, { manualOnly, surface: "card", mode, noColor });

      if (!expanded) {
        const styledNames = skills.map((s) => renderName(s.name, s.manualOnly)).join(paint.fg("dim", " · "));
        return [fitText(`${head}  ${styledNames}${hint}`, safeWidth, { ellipsis: "…" })];
      }

      const lines = [fitText(`${head}${hint}`, safeWidth, { ellipsis: "…" })];
      const maxBytes = skills.reduce((max, s) => Math.max(max, s.status === "unreadable" ? 0 : Math.max(0, s.bytes)), 0);
      const statuses = skills.map((s) => formatTranscriptStatus(paint, s, formatBytes));
      const statusW = Math.max(8, ...statuses.map((st) => visibleWidth(st)));
      const maxNameW = Math.max(1, skills.reduce((max, s) => Math.max(max, visibleWidth(s.name)), 0));
      // Reserve columns for branch (5), separators (4), byte meter (6), and status so narrow widths
      // truncate the skill name first rather than clipping the meter or error/byte status.
      const fixedLeadCols = 5 + 2 + METER_CELLS + 2 + statusW;
      const nameW = Math.max(1, Math.min(28, maxNameW, safeWidth - fixedLeadCols));

      skills.forEach((s, idx) => {
        const branch = paint.fg("border", idx === skills.length - 1 ? "   └ " : "   ├ ");
        const clippedName = fitPlainText(s.name, nameW);
        const meter = renderBytesMeter({
          bytes: s.bytes,
          maxBytes,
          manualOnly: s.manualOnly,
          unreadable: s.status === "unreadable",
          mode,
          noColor,
        });
        const prefix = `${branch}${padTo(renderName(clippedName, s.manualOnly), nameW)}  ${meter}  `;
        const status = statuses[idx]!;
        const room = safeWidth - visibleWidth(prefix) - statusW - 2;
        const row = room >= 12
          ? `${prefix}${padTo(status, statusW)}  ${paint.fg("muted", middleEllipsis(formatHomePath(s.location, process.env.HOME), room))}`
          : `${prefix}${status}`;
        lines.push(fitText(row, safeWidth, { ellipsis: "…" }));
      });
      return lines;
    },
    invalidate() {
      // Stateless rendering per width and theme.
    },
  };
}
