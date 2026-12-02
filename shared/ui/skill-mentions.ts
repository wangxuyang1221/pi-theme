import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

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
        out += `${span.open}${text.slice(idx, endInChunk)}${span.close}`;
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

  const lineOffsets: number[] = [];
  let offset = 0;
  for (const l of logicalLines) {
    lineOffsets.push(offset);
    offset += l.length + 1;
  }

  const out = [...lines];
  for (let row = 1; row < bottomBorderIndex; row++) {
    const vl = visualLines[hiddenAbove + (row - 1)];
    if (!vl) continue;
    const logicalLine = logicalLines[vl.logicalLine];
    if (logicalLine === undefined) continue;
    const lineBase = lineOffsets[vl.logicalLine]!;
    const sliceStart = lineBase + vl.startCol;
    const sliceEnd = sliceStart + vl.length;

    // Resolve intersecting spans before any string work so rows without mentions stay byte-identical
    // and skip the strip/verify pass entirely.
    const rowSpans: PaintSpan[] = [];
    for (const m of mentions) {
      if (m.end <= sliceStart || m.start >= sliceEnd) continue;
      const localStart = Math.max(0, m.start - sliceStart);
      const localEnd = Math.min(vl.length, m.end - sliceStart);
      if (localEnd <= localStart) continue;
      rowSpans.push({
        start: paddingX + localStart,
        end: paddingX + localEnd,
        open: paintSeq.open,
        close: paintSeq.close,
      });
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
