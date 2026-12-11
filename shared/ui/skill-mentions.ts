import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequencesFast } from "./layout.js";
import { isNoColor } from "./tool-preview-lines.js";

export const INLINE_SKILLS_PROBE = "pi-ext/inline-skills/probe";
export const INLINE_SKILLS_ANNOUNCE = "pi-ext/inline-skills/announce";

export interface MentionSpan {
  /** UTF-16 offsets into the full logical draft text (lines joined by "\n"). */
  start: number;
  end: number;
  name: string;
  manualOnly: boolean;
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

export interface PaintSpan {
  start: number;
  end: number;
  open: string;
  close: string;
}

const FAKE_CURSOR_START = "\x1b_pi:fc\x07";
const FAKE_CURSOR_END = "\x1b_pi:/fc\x07";
const CURSOR_MARKER = "\x1b_pi:c\x07";

/**
 * Resolve zero-width ANSI open/close sequences for composer mention highlighting.
 * Never emits `\x1b[0m` so surrounding composer surface backgrounds stay intact.
 */
export function resolveMentionPaintSequences(
  theme: Theme,
  style: ComposerStyle,
  skin?: InlineSkillsSkin,
): { open: string; close: string } | undefined {
  if (isNoColor() || style.paint === "none") return undefined;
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
  visibleText: string;
  visibleLength: number;
}

function tokenizeRenderedLine(line: string): TokenChunk[] {
  const chunks: TokenChunk[] = [];
  let i = 0;
  while (i < line.length) {
    if (line.charCodeAt(i) === 0x1b) {
      if (line.startsWith(FAKE_CURSOR_START, i)) {
        const endIdx = line.indexOf(FAKE_CURSOR_END, i + FAKE_CURSOR_START.length);
        if (endIdx !== -1) {
          const raw = line.slice(i, endIdx + FAKE_CURSOR_END.length);
          const inner = stripTerminalSequencesFast(line.slice(i + FAKE_CURSOR_START.length, endIdx));
          chunks.push({ kind: "fc", raw, visibleText: inner, visibleLength: inner.length });
          i = endIdx + FAKE_CURSOR_END.length;
          continue;
        }
      }
      if (line.startsWith(CURSOR_MARKER, i)) {
        chunks.push({ kind: "escape", raw: CURSOR_MARKER, visibleText: "", visibleLength: 0 });
        i += CURSOR_MARKER.length;
        continue;
      }
      const next = line.charCodeAt(i + 1);
      if (next === 0x5b) {
        let j = i + 2;
        while (j < line.length && (line.charCodeAt(j) < 0x40 || line.charCodeAt(j) > 0x7e)) j++;
        if (j < line.length) j++;
        chunks.push({ kind: "escape", raw: line.slice(i, j), visibleText: "", visibleLength: 0 });
        i = j;
        continue;
      }
      if (next === 0x5d || next === 0x5f) {
        let j = i + 2;
        while (j < line.length) {
          if (line.charCodeAt(j) === 0x07) {
            j++;
            break;
          }
          if (line.charCodeAt(j) === 0x1b && line.charCodeAt(j + 1) === 0x5c) {
            j += 2;
            break;
          }
          j++;
        }
        chunks.push({ kind: "escape", raw: line.slice(i, j), visibleText: "", visibleLength: 0 });
        i = j;
        continue;
      }
    }
    const nextEsc = line.indexOf("\x1b", i + 1);
    const j = nextEsc === -1 ? line.length : nextEsc;
    const raw = line.slice(i, j);
    chunks.push({ kind: "text", raw, visibleText: raw, visibleLength: raw.length });
    i = j;
  }
  return chunks;
}

function isSortedByStart(spans: readonly PaintSpan[]): boolean {
  for (let i = 1; i < spans.length; i++) {
    if (spans[i]!.start < spans[i - 1]!.start) return false;
  }
  return true;
}

function paintTokenizedLineSpans(chunks: readonly TokenChunk[], spans: readonly PaintSpan[]): string {
  const sorted = spans.length <= 1 || isSortedByStart(spans) ? spans : [...spans].sort((a, b) => a.start - b.start);
  let visOffset = 0;
  let spanIdx = 0;
  let out = "";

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
      while (spanIdx < sorted.length && sorted[spanIdx]!.end <= globalPos) spanIdx++;
      const span = spanIdx < sorted.length ? sorted[spanIdx] : undefined;
      if (span && globalPos >= span.start) {
        const endInChunk = Math.min(text.length, span.end - visOffset);
        out += `${span.open}${text.slice(idx, endInChunk)}${span.close}`;
        idx = endInChunk;
      } else {
        const nextBoundary = span ? Math.min(text.length, span.start - visOffset) : text.length;
        out += text.slice(idx, nextBoundary);
        idx = nextBoundary;
      }
    }
    visOffset += text.length;
  }
  return out;
}

function paintPlainLineSpans(line: string, spans: readonly PaintSpan[]): string {
  const sorted = spans.length <= 1 || isSortedByStart(spans) ? spans : [...spans].sort((a, b) => a.start - b.start);
  let pos = 0;
  let out = "";
  const len = line.length;
  for (let i = 0; i < sorted.length; i++) {
    const span = sorted[i]!;
    if (span.end <= pos || span.start >= len) continue;
    const start = Math.max(pos, span.start);
    const end = Math.min(len, span.end);
    if (start > pos) out += line.slice(pos, start);
    if (end > start) out += `${span.open}${line.slice(start, end)}${span.close}`;
    pos = end;
  }
  if (pos < len) out += line.slice(pos);
  return out;
}

/**
 * Paint visible UTF-16 ranges `[start, end)` on a rendered editor line without ever injecting SGR
 * inside `\x1b_pi:c\x07` or `\x1b_pi:fc\x07...\x1b_pi:/fc\x07` markers, preserving exact `visibleWidth`.
 */
export function paintLineSpans(line: string, spans: readonly PaintSpan[]): string {
  if (spans.length === 0) return line;
  if (line.indexOf("\x1b") === -1) return paintPlainLineSpans(line, spans);
  return paintTokenizedLineSpans(tokenizeRenderedLine(line), spans);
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
}): string[] {
  const { lines, bottomBorderIndex, hiddenAbove, paddingX, logicalLines, visualLines, mentions, paintSeq } = options;
  if (!visualLines || mentions.length === 0 || !paintSeq) {
    return [...lines];
  }

  let lineOffsets: number[] | undefined;
  if (logicalLines.length > 1) {
    lineOffsets = new Array<number>(logicalLines.length);
    let offset = 0;
    for (let i = 0; i < logicalLines.length; i++) {
      lineOffsets[i] = offset;
      offset += logicalLines[i]!.length + 1;
    }
  }

  const out = [...lines];
  for (let row = 1; row < bottomBorderIndex; row++) {
    const vl = visualLines[hiddenAbove + (row - 1)];
    if (!vl) continue;
    const logicalLine = logicalLines[vl.logicalLine];
    if (logicalLine === undefined) continue;
    const lineBase = lineOffsets ? lineOffsets[vl.logicalLine]! : 0;
    const sliceStart = lineBase + vl.startCol;
    const sliceEnd = sliceStart + vl.length;

    // Resolve intersecting spans before any string work so rows without mentions stay byte-identical
    // and skip the strip/verify pass entirely.
    let rowSpans: PaintSpan[] | undefined;
    for (let mIdx = 0; mIdx < mentions.length; mIdx++) {
      const m = mentions[mIdx]!;
      if (m.end <= sliceStart || m.start >= sliceEnd) continue;
      const localStart = Math.max(0, m.start - sliceStart);
      const localEnd = Math.min(vl.length, m.end - sliceStart);
      if (localEnd <= localStart) continue;
      if (!rowSpans) rowSpans = [];
      rowSpans.push({
        start: paddingX + localStart,
        end: paddingX + localEnd,
        open: paintSeq.open,
        close: paintSeq.close,
      });
    }
    if (!rowSpans) continue;

    const expectedText = vl.startCol === 0 && vl.length === logicalLine.length
      ? logicalLine
      : logicalLine.slice(vl.startCol, vl.startCol + vl.length);
    const rendered = out[row]!;
    if (rendered.indexOf("\x1b") === -1) {
      if (!rendered.startsWith(expectedText, paddingX)) continue;
      out[row] = paintPlainLineSpans(rendered, rowSpans);
      continue;
    }
    const chunks = tokenizeRenderedLine(rendered);
    let visible = "";
    for (let c = 0; c < chunks.length; c++) {
      const chunk = chunks[c]!;
      if (chunk.visibleLength > 0) visible += chunk.visibleText;
    }
    if (!visible.startsWith(expectedText, paddingX)) {
      continue;
    }

    out[row] = paintTokenizedLineSpans(chunks, rowSpans);
  }
  return out;
}
