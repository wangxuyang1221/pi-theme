import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";

export const INLINE_SKILLS_PROBE = "pi-ext/inline-skills/probe";
export const INLINE_SKILLS_ANNOUNCE = "pi-ext/inline-skills/announce";

export interface MentionSpan {
  /** UTF-16 offsets into the full logical draft text (lines joined by "\n"). */
  start: number;
  end: number;
  name: string;
  manualOnly: boolean;
}

export interface ActiveTriggerSpan {
  /** UTF-16 offsets into the full logical draft text (lines joined by "\n"). */
  start: number;
  sigilEnd: number;
  end: number;
}

export interface AnsiSeqPair {
  open: string;
  close: string;
}

export interface MentionPaintSpec {
  sigil: AnsiSeqPair;
  name: AnsiSeqPair;
}

export interface MentionSpanContext {
  readonly theme: Theme;
  readonly style: ComposerStyle;
  /** Exact raw mention text including sigil, e.g. `$verify-aside`. */
  readonly rawText: string;
  readonly name: string;
  readonly manualOnly: boolean;
}

export interface TranscriptSkillSummary {
  readonly name: string;
  readonly location: string;
  readonly bytes: number;
  readonly status: "loaded" | "unreadable" | "omitted";
  readonly manualOnly: boolean;
}

export type InlineSkillsPaintMode = "fg" | "chip" | "none";

export interface ComposerStyle {
  paint: InlineSkillsPaintMode;
  cjkAutoTrigger: boolean;
  showBar: boolean;
}

export interface InlineSkillsSkin {
  themeName: string;
  mentionFg: ThemeColor;
  chipBg: ThemeBg;
  restoreBg?: (theme: Theme) => string;
  barPrefix: string;
  card: "codex" | "claude" | "native";
  resolveMentionPaint?: (theme: Theme, style: ComposerStyle) => MentionPaintSpec | undefined;
  /** Optional rich per-subrange painter returning local offsets `[start, end)` within `rawText`. */
  resolveMentionSpans?: (ctx: MentionSpanContext) => readonly PaintSpan[] | undefined;
  resolveActiveTriggerPaint?: (theme: Theme, style: ComposerStyle) => MentionPaintSpec | undefined;
  /** Optional formatter for resolved mentions in submitted user-message Markdown. */
  formatUserMention?: (mention: { rawText: string; name: string; manualOnly: boolean }) => string | undefined;
  renderBar?: (options: { theme: Theme; width: number; mentions: readonly MentionSpan[] }) => string[];
  renderTranscriptCard?: (options: {
    theme: Theme;
    skills: readonly TranscriptSkillSummary[];
    expanded: boolean;
    expandHintText: string;
    totalBytes: number;
    formatBytes: (bytes: number) => string;
  }) => Component;
}

export interface InlineSkillsHandle {
  readonly protocol: 1;
  readonly version: string;
  findMentions(text: string): readonly MentionSpan[];
  isCjkTriggerContext(lines: readonly string[], cursorLine: number, cursorCol: number): boolean;
  notifyAutocompleteEscape(lines: readonly string[], cursorLine: number, cursorCol: number): void;
  getStyle(): ComposerStyle;
  onStyleChange(listener: () => void): () => void;
  registerSkin(skin: InlineSkillsSkin): () => void;
  /** Optional idempotent user-message mention formatter so theme-first layouts wrap post-formatted mentions. */
  formatUserMarkdown?(markdown: string, messageId?: string): string;
}

export interface InlineSkillsProbePayload {
  protocol: 1;
  handle?: InlineSkillsHandle;
}

export interface VisualLineSlice {
  logicalLine: number;
  startCol: number;
  length: number;
}

interface EditorVisualLayoutRowLike {
  logicalLine?: unknown;
  startCol?: unknown;
  length?: unknown;
  text?: unknown;
}

interface EditorVisualLayoutSource {
  lastWidth?: unknown;
  getVisualLayout?: (width: number) => { rows?: unknown } | undefined;
}

/**
 * Read validated visual line slices from Pi 1.11+'s cached Editor layout without mutating host state.
 * Must be called after `super.render(width)` so `lastWidth` matches the inner layout width.
 */
export function readEditorVisualLines(
  editor: object,
  logicalLines: readonly string[],
): readonly VisualLineSlice[] | undefined {
  if (logicalLines.length === 0) return undefined;
  const source = editor as EditorVisualLayoutSource;
  if (typeof source.getVisualLayout !== "function") return undefined;
  const width = source.lastWidth;
  if (typeof width !== "number" || !Number.isFinite(width) || width <= 0) return undefined;

  let layout: { rows?: unknown } | undefined;
  try {
    layout = source.getVisualLayout.call(editor, width);
  } catch {
    return undefined;
  }
  if (!layout || typeof layout !== "object" || !Array.isArray(layout.rows)) return undefined;

  const slices: VisualLineSlice[] = [];
  for (const entry of layout.rows as readonly EditorVisualLayoutRowLike[]) {
    if (!entry || typeof entry !== "object") return undefined;
    const { logicalLine, startCol, length, text } = entry;
    if (
      typeof logicalLine !== "number" || !Number.isInteger(logicalLine)
      || logicalLine < 0 || logicalLine >= logicalLines.length
      || typeof startCol !== "number" || !Number.isInteger(startCol) || startCol < 0
      || typeof length !== "number" || !Number.isInteger(length) || length < 0
    ) {
      return undefined;
    }
    const lineText = logicalLines[logicalLine]!;
    if (startCol + length > lineText.length) return undefined;
    if (typeof text === "string" && lineText.slice(startCol, startCol + length) !== text) {
      return undefined;
    }
    slices.push({ logicalLine, startCol, length });
  }
  return slices;
}

export interface PaintSpan {
  start: number;
  end: number;
  open: string;
  close: string;
  /** Optional same-width (1:1 cell) visual substitution applied only outside cursor markers. */
  replaceText?: string;
}

const FAKE_CURSOR_START = "\x1b_pi:fc\x07";
const FAKE_CURSOR_END = "\x1b_pi:/fc\x07";
const CURSOR_MARKER = "\x1b_pi:c\x07";

function isNoColorEnv(): boolean {
  return Boolean(process.env.NO_COLOR && process.env.NO_COLOR.length > 0);
}

/**
 * Resolve zero-width ANSI open/close sequences for composer mention highlighting.
 * Never emits `\x1b[0m` so surrounding composer surface backgrounds stay intact.
 */
export function resolveMentionPaintSequences(
  theme: Theme,
  style: ComposerStyle,
  skin?: InlineSkillsSkin,
): { open: string; close: string } | undefined {
  if (isNoColorEnv() || style.paint === "none") return undefined;
  const fgToken: ThemeColor = skin?.mentionFg ?? "mdCode";
  const fg = theme.getFgAnsi(fgToken);
  if (!fg) return undefined;
  if (style.paint === "chip") {
    const bgToken: ThemeBg = skin?.chipBg ?? "selectedBg";
    const bg = theme.getBgAnsi(bgToken);
    const restoreBg = skin?.restoreBg?.(theme) || "\x1b[49m";
    return {
      open: `${fg}${bg}`,
      close: `\x1b[39m${restoreBg}`,
    };
  }
  return { open: fg, close: "\x1b[39m" };
}

interface TokenChunk {
  kind: "text" | "escape" | "fc";
  raw: string;
  visibleLength: number;
}

function tokenizeRenderedLine(line: string): TokenChunk[] {
  const chunks: TokenChunk[] = [];
  let i = 0;
  while (i < line.length) {
    if (line.startsWith(FAKE_CURSOR_START, i)) {
      const endIdx = line.indexOf(FAKE_CURSOR_END, i + FAKE_CURSOR_START.length);
      if (endIdx !== -1) {
        const raw = line.slice(i, endIdx + FAKE_CURSOR_END.length);
        const inner = stripTerminalSequences(line.slice(i + FAKE_CURSOR_START.length, endIdx));
        chunks.push({ kind: "fc", raw, visibleLength: inner.length });
        i = endIdx + FAKE_CURSOR_END.length;
        continue;
      }
    }
    if (line.startsWith(CURSOR_MARKER, i)) {
      chunks.push({ kind: "escape", raw: CURSOR_MARKER, visibleLength: 0 });
      i += CURSOR_MARKER.length;
      continue;
    }
    if (line.charCodeAt(i) === 0x1b) {
      const next = line[i + 1];
      if (next === "[") {
        let j = i + 2;
        while (j < line.length && (line.charCodeAt(j) < 0x40 || line.charCodeAt(j) > 0x7e)) j++;
        if (j < line.length) j++;
        chunks.push({ kind: "escape", raw: line.slice(i, j), visibleLength: 0 });
        i = j;
        continue;
      }
      if (next === "]" || next === "_") {
        let j = i + 2;
        while (j < line.length) {
          if (line.charCodeAt(j) === 0x07) {
            j++;
            break;
          }
          if (line.charCodeAt(j) === 0x1b && line[j + 1] === "\\") {
            j += 2;
            break;
          }
          j++;
        }
        chunks.push({ kind: "escape", raw: line.slice(i, j), visibleLength: 0 });
        i = j;
        continue;
      }
    }
    let j = i + 1;
    while (j < line.length && line.charCodeAt(j) !== 0x1b) j++;
    const raw = line.slice(i, j);
    chunks.push({ kind: "text", raw, visibleLength: raw.length });
    i = j;
  }
  return chunks;
}

/**
 * Paint visible UTF-16 ranges `[start, end)` on a rendered editor line without ever injecting SGR
 * inside `\x1b_pi:c\x07` or `\x1b_pi:fc\x07...\x1b_pi:/fc\x07` markers, preserving exact `visibleWidth`.
 */
export function paintLineSpans(line: string, spans: readonly PaintSpan[]): string {
  if (spans.length === 0) return line;
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const chunks = tokenizeRenderedLine(line);
  let visOffset = 0;
  let out = "";

  const activeSpanAt = (pos: number): PaintSpan | undefined => {
    for (const s of sorted) {
      if (pos >= s.start && pos < s.end) return s;
      if (s.start > pos) break;
    }
    return undefined;
  };

  for (const chunk of chunks) {
    if (chunk.kind === "escape") {
      out += chunk.raw;
      continue;
    }
    if (chunk.kind === "fc") {
      out += chunk.raw;
      visOffset += chunk.visibleLength;
      continue;
    }
    const text = chunk.raw;
    let idx = 0;
    while (idx < text.length) {
      const globalPos = visOffset + idx;
      const span = activeSpanAt(globalPos);
      if (span) {
        const endInChunk = Math.min(text.length, span.end - visOffset);
        const slice = text.slice(idx, endInChunk);
        const display =
          span.replaceText !== undefined
          && globalPos === span.start
          && endInChunk - idx === span.end - span.start
            ? span.replaceText
            : slice;
        out += `${span.open}${display}${span.close}`;
        idx = endInChunk;
      } else {
        let nextBoundary = text.length;
        for (const s of sorted) {
          if (s.start > globalPos) {
            nextBoundary = Math.min(nextBoundary, s.start - visOffset);
            break;
          }
        }
        out += text.slice(idx, nextBoundary);
        idx = nextBoundary;
      }
    }
    visOffset += text.length;
  }
  return out;
}

export function resolveMentionPaintSpec(
  theme: Theme,
  style: ComposerStyle,
  skin?: InlineSkillsSkin,
): MentionPaintSpec | undefined {
  if (isNoColorEnv() || style.paint === "none") return undefined;
  if (skin?.resolveMentionPaint) {
    return skin.resolveMentionPaint(theme, style);
  }
  const single = resolveMentionPaintSequences(theme, style, skin);
  return single ? { sigil: single, name: single } : undefined;
}

/**
 * Project logical MentionSpans onto rendered text rows `lines[1 .. bottomBorderIndex - 1]`.
 * Verifies every visual slice against stripped visible text before painting; skips on mismatch.
 */
export function paintEditorFrameMentions(options: {
  lines: readonly string[];
  bottomBorderIndex: number;
  hiddenAbove: number;
  paddingX: number;
  logicalLines: readonly string[];
  visualLines: readonly VisualLineSlice[] | undefined;
  mentions: readonly MentionSpan[];
  paintSeq: { open: string; close: string } | undefined;
  mentionPaint?: MentionPaintSpec | undefined;
  resolveMentionSubSpans?: ((mention: MentionSpan, rawText: string) => readonly PaintSpan[] | undefined) | undefined;
  activeTrigger?: ActiveTriggerSpan | undefined;
  activeTriggerPaint?: MentionPaintSpec | undefined;
}): string[] {
  const {
    lines,
    bottomBorderIndex,
    hiddenAbove,
    paddingX,
    logicalLines,
    visualLines,
    mentions,
    paintSeq,
    mentionPaint,
    resolveMentionSubSpans,
    activeTrigger,
    activeTriggerPaint,
  } = options;
  const resolvedMention = mentionPaint ?? (paintSeq ? { sigil: paintSeq, name: paintSeq } : undefined);
  const hasMentions = mentions.length > 0 && Boolean(resolvedMention || resolveMentionSubSpans);
  const hasTrigger = Boolean(activeTrigger && activeTriggerPaint);
  if (!visualLines || (!hasMentions && !hasTrigger)) {
    return [...lines];
  }

  const lineOffsets: number[] = [];
  let offset = 0;
  for (const l of logicalLines) {
    lineOffsets.push(offset);
    offset += l.length + 1;
  }
  const fullDraft = resolveMentionSubSpans ? logicalLines.join("\n") : "";

  const out = [...lines];
  for (let row = 1; row < bottomBorderIndex; row++) {
    const vl = visualLines[hiddenAbove + (row - 1)];
    if (!vl) continue;
    const logicalLine = logicalLines[vl.logicalLine];
    if (logicalLine === undefined) continue;
    const lineBase = lineOffsets[vl.logicalLine]!;
    const sliceStart = lineBase + vl.startCol;
    const sliceEnd = sliceStart + vl.length;

    const pushSplitSpan = (
      rowSpans: PaintSpan[],
      start: number,
      sigilEnd: number,
      end: number,
      spec: MentionPaintSpec,
    ): void => {
      if (spec.sigil.open === spec.name.open && spec.sigil.close === spec.name.close) {
        const cStart = Math.max(sliceStart, start);
        const cEnd = Math.min(sliceEnd, end);
        if (cEnd > cStart && spec.sigil.open) {
          rowSpans.push({
            start: paddingX + (cStart - sliceStart),
            end: paddingX + (cEnd - sliceStart),
            open: spec.sigil.open,
            close: spec.sigil.close,
          });
        }
        return;
      }
      const sStart = Math.max(sliceStart, start);
      const sEnd = Math.min(sliceEnd, sigilEnd);
      if (sEnd > sStart && spec.sigil.open) {
        rowSpans.push({
          start: paddingX + (sStart - sliceStart),
          end: paddingX + (sEnd - sliceStart),
          open: spec.sigil.open,
          close: spec.sigil.close,
        });
      }
      const nStart = Math.max(sliceStart, sigilEnd);
      const nEnd = Math.min(sliceEnd, end);
      if (nEnd > nStart && spec.name.open) {
        rowSpans.push({
          start: paddingX + (nStart - sliceStart),
          end: paddingX + (nEnd - sliceStart),
          open: spec.name.open,
          close: spec.name.close,
        });
      }
    };

    // Resolve intersecting spans before any string work so rows without mentions stay byte-identical
    // and skip the strip/verify pass entirely.
    const rowSpans: PaintSpan[] = [];
    for (const m of mentions) {
      if (m.end <= sliceStart || m.start >= sliceEnd) continue;
      const custom = resolveMentionSubSpans?.(m, fullDraft.slice(m.start, m.end));
      if (custom && custom.length > 0) {
        for (const sub of custom) {
          const absStart = m.start + sub.start;
          const absEnd = m.start + sub.end;
          const cStart = Math.max(sliceStart, absStart);
          const cEnd = Math.min(sliceEnd, absEnd);
          if (cEnd > cStart && sub.open) {
            rowSpans.push({
              start: paddingX + (cStart - sliceStart),
              end: paddingX + (cEnd - sliceStart),
              open: sub.open,
              close: sub.close,
              replaceText: cStart === absStart && cEnd === absEnd ? sub.replaceText : undefined,
            });
          }
        }
      } else if (resolvedMention) {
        pushSplitSpan(rowSpans, m.start, Math.min(m.end, m.start + 1), m.end, resolvedMention);
      }
    }
    if (activeTrigger && activeTriggerPaint && activeTrigger.end > sliceStart && activeTrigger.start < sliceEnd) {
      const overlapsCommitted = mentions.some((m) => m.start < activeTrigger.end && m.end > activeTrigger.start);
      if (!overlapsCommitted) {
        pushSplitSpan(rowSpans, activeTrigger.start, activeTrigger.sigilEnd, activeTrigger.end, activeTriggerPaint);
      }
    }
    if (rowSpans.length === 0) continue;

    const expectedText = logicalLine.slice(vl.startCol, vl.startCol + vl.length);
    const rendered = out[row]!;
    const visible = stripTerminalSequences(
      rendered.replace(/\x1b_pi:fc\x07([\s\S]*?)\x1b_pi:\/fc\x07/g, "$1").replace(/\x1b_pi:c\x07/g, ""),
    );
    if (visible.slice(paddingX, paddingX + expectedText.length) !== expectedText) {
      continue;
    }

    out[row] = paintLineSpans(rendered, rowSpans);
  }
  return out;
}
