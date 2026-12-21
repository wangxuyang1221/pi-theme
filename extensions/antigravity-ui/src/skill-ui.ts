import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  foregroundAnsi,
  rgbColor,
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
  type ColorMode,
  type RgbTuple,
} from "./palette.js";

// Quiet, low-contrast tones for the below-editor receipt so it stays subordinate to the draft.
const BAR_PREFIX_FG: RgbTuple = [84, 96, 112];      // #546070
const BAR_NAME_FG: RgbTuple = [132, 146, 166];      // #8492a6
const BAR_MANUAL_FG: RgbTuple = [138, 120, 88];     // #8a7858
const BAR_SEP_FG: RgbTuple = [60, 69, 85];          // #3c4555

// Quiet Swiss autocomplete dropdown tones.
const SWISS_DIM_FG: RgbTuple = [88, 100, 116];      // #586474
const SWISS_PROJ_DIM: RgbTuple = [84, 146, 114];    // #549272
const SOFT_DESC_FG: RgbTuple = [202, 211, 222];     // #cad3de

// Editor and transcript card skill token tones (soft ice italic + neutral slate gray underline).
const PUNCT_DIM_FG: RgbTuple = [96, 108, 124];      // #606c7c
const SOFT_ICE_FG: RgbTuple = [200, 220, 248];      // #c8dcf8
const EDITOR_GRAY_UL: RgbTuple = [94, 106, 122];    // #5e6a7a

// Sent Razor Strip (#232934 surface) calibrated tones.
const SENT_ICE_FG: RgbTuple = [208, 226, 251];      // #d0e2fb
const SENT_PUNCT_FG: RgbTuple = [110, 124, 144];    // #6e7c90
const SENT_GRAY_UL: RgbTuple = [118, 132, 152];     // #768498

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

/**
 * Render the Quiet Swiss skill autocomplete dropdown aligned to Antigravity's `>` prompt axis.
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
  const visibleSlice = view.items.slice(view.startIndex, view.endIndex);
  const items = visibleSlice.map(parseSkillItem);
  const total = view.items.length;
  const currentNum = view.selectedIndex + 1;

  const lines: string[] = [];
  const widestName = items.reduce((max, it) => Math.max(max, visibleWidth(it.bareName)), 0);
  const nameColW = Math.min(Math.max(12, widestName), Math.max(12, Math.min(24, Math.floor(safeWidth * 0.30))));
  const showScope = safeWidth >= 54;
  const scopeColW = 7; // fits "project"
  const rightMargin = safeWidth >= 40 ? 2 : 1;

  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx]!;
    const selected = view.startIndex + idx === view.selectedIndex;
    const marker = selected ? paint.fg("borderAccent", "▸") : " ";
    const clippedName = fitText(it.bareName, nameColW, { ellipsis: "…" });
    const nameStyled = selected
      ? paint.bold(paint.fg("toolTitle", clippedName))
      : paint.fg("muted", clippedName);
    const namePad = " ".repeat(Math.max(0, nameColW - visibleWidth(nameStyled)));

    let scopeSegment = "";
    if (showScope) {
      const rawLabel = it.inUse
        ? "active"
        : it.manual
          ? "manual"
          : (it.scope || "skill").slice(0, scopeColW);
      const padded = rawLabel.padStart(scopeColW);
      let styledLabel: string;
      if (it.inUse) styledLabel = paint.fg("success", padded);
      else if (it.manual) styledLabel = paint.fg("warning", padded);
      else if (it.scope === "project") {
        styledLabel = selected ? paint.fg("success", padded) : paint.rgb(SWISS_PROJ_DIM, padded);
      } else {
        styledLabel = selected ? paint.fg("accent", padded) : paint.rgb(SWISS_DIM_FG, padded);
      }
      scopeSegment = `  ${styledLabel} ${paint.fg("border", "·")}`;
    }

    const lead = ` ${marker} ${nameStyled}${namePad}${scopeSegment} `;
    const leadW = visibleWidth(lead);
    const descRoom = safeWidth - leadW - rightMargin;

    let row: string;
    if (descRoom >= 10 && it.description) {
      const descClipped = fitText(it.description, descRoom, { ellipsis: "…" });
      const descStyled = selected
        ? paint.rgb(SOFT_DESC_FG, descClipped)
        : paint.fg("dim", descClipped);
      row = `${lead}${descStyled}`;
    } else {
      row = lead.trimEnd();
    }

    lines.push(fitText(row, safeWidth, { pad: true }));
  }

  const countText = paint.fg("dim", `${currentNum} of ${total}`);
  const hints = safeWidth >= 54
    ? paint.rgb(SWISS_DIM_FG, "  ·  ↑↓ move · tab insert · esc close")
    : safeWidth >= 34
      ? paint.rgb(SWISS_DIM_FG, "  ·  tab insert · esc close")
      : "";
  lines.push(fitText(`   ${countText}${hints}`, safeWidth, { ellipsis: "…", pad: true }));

  return { lines, itemCount: items.length };
}

/** Render the quiet, subdued `◦ will load` bar below the editor. */
export function renderAntigravityActiveSkillsBar(options: {
  theme: Theme;
  width: number;
  mentions: readonly MentionSpan[];
}): string[] {
  const { theme, width, mentions } = options;
  const safeWidth = normalizeWidth(width);
  if (safeWidth < 24 || mentions.length === 0) return [];
  const paint = agPaint(theme);

  if (safeWidth < 48) {
    const lead = paint.rgb(BAR_PREFIX_FG, "◦ will load");
    const count = paint.rgb(BAR_NAME_FG, `${mentions.length} skill${mentions.length > 1 ? "s" : ""}`);
    return [fitText(`   ${lead}  ${count}`, safeWidth, { ellipsis: "…" })];
  }

  const lead = paint.rgb(BAR_PREFIX_FG, "◦ will load");
  const sep = paint.rgb(BAR_SEP_FG, " · ");
  const names = mentions
    .map((m) => paint.rgb(BAR_NAME_FG, m.name) + (m.manualOnly ? paint.rgb(BAR_MANUAL_FG, " (manual)") : ""))
    .join(sep);
  return [fitText(`   ${lead}  ${names}`, safeWidth, { ellipsis: "…" })];
}

function renderSyncedTranscriptSkill(name: string, theme: Theme): string {
  if (isNoColor()) return name;
  const mode = colorModeOf(theme);
  const ulColor = underlineColorSeq(EDITOR_GRAY_UL, mode);
  const textFg = fgSeq(SOFT_ICE_FG, mode);
  const punctFg = fgSeq(PUNCT_DIM_FG, mode);

  let out = "";
  for (const ch of name) {
    const isSep = isSeparatorChar(ch);
    const fg = isSep ? punctFg : textFg;
    const italicOn = isSep ? "" : "\x1b[3m";
    const italicOff = isSep ? "" : "\x1b[23m";
    out += `${italicOn}${fg}\x1b[4m${ulColor}${ch}\x1b[59m\x1b[24m${italicOff}\x1b[39m`;
  }
  return out;
}

/**
 * Render the `• Loaded N skill(s)` activation transcript card with skill names synced
 * to the soft ice italic + neutral gray underline treatment and single-line path ellipsis on expand.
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
      const hint = expandHintText ? `  ${paint.fg("dim", expandHintText)}` : "";
      const lines: string[] = [];

      const formatStatus = (s: TranscriptSkillSummary): string => {
        if (s.status === "unreadable") return paint.fg("error", "✕ unreadable");
        if (s.status === "omitted") return paint.fg("warning", `⚠ ${formatBytes(s.bytes)}`);
        return paint.fg("dim", formatBytes(s.bytes));
      };

      const countText = `Loaded ${skills.length} skill${skills.length > 1 ? "s" : ""}`;
      const sep = paint.fg("dim", " · ");
      const styledNames = skills.map((s) => renderSyncedTranscriptSkill(s.name, theme)).join(sep);

      if (!expanded) {
        lines.push(fitText(
          ` ${paint.fg("accent", "•")} ${paint.bold(paint.fg("text", countText))}  ${styledNames}${hint}`,
          safeWidth,
          { ellipsis: "…" },
        ));
      } else {
        lines.push(fitText(
          ` ${paint.fg("accent", "•")} ${paint.bold(paint.fg("text", countText))}${hint}`,
          safeWidth,
          { ellipsis: "…" },
        ));
        skills.forEach((s, idx) => {
          const branch = idx === 0 ? "   └ " : "     ";
          const lead = `${paint.fg("dim", branch)}${renderSyncedTranscriptSkill(s.name, theme)}`;
          const manual = s.manualOnly ? paint.rgb(BAR_MANUAL_FG, " · manual") : "";
          const tail = ` ${paint.fg("dim", "·")} ${formatStatus(s)}${manual}`;
          const roomForPath = safeWidth - visibleWidth(lead) - visibleWidth(tail) - 2;
          const rawPath = formatHomePath(s.location, process.env.HOME);
          const pathText = roomForPath >= 12 ? middleEllipsis(rawPath, roomForPath) : "";
          const row = pathText ? `${lead}  ${paint.fg("muted", pathText)}${tail}` : `${lead}${tail}`;
          lines.push(fitText(row, safeWidth, { ellipsis: "…" }));
        });
      }
      return lines;
    },
    invalidate() {
      // Stateless rendering per width and theme.
    },
  };
}
