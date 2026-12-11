import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

const BACKGROUND_RESET = "\x1b[49m";
const PAD_OPTIONS = { pad: true } as const;
const PAD_SPACES = ["", " ", "  ", "   ", "    "] as const;
let graphemeSegmenter: Intl.Segmenter | undefined;

function getGraphemeSegmenter(): Intl.Segmenter {
  return (graphemeSegmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" }));
}

declare const visualRowCountBrand: unique symbol;

/** Nominal count of hidden wrapped display rows (not interchangeable with raw source lines). */
export type VisualRowCount = number & { readonly [visualRowCountBrand]: true };

export function asVisualRowCount(count: number): VisualRowCount {
  return Math.max(0, Math.floor(count)) as VisualRowCount;
}

export interface FitToWidthOptions {
  ellipsis?: string;
  pad?: boolean;
}

export interface PrioritizedSegment {
  text: string;
  priority: number;
}

export interface ContextPercent {
  percent: number | null;
}

export function normalizeWidth(width: number): number {
  if (!Number.isFinite(width)) return 0;
  return Math.max(0, Math.floor(width));
}

export function normalizeOutputPad(outputPad: number | undefined): number {
  if (typeof outputPad !== "number" || !Number.isFinite(outputPad)) return 0;
  return Math.max(0, Math.floor(outputPad));
}

/** Resolve horizontal padding while keeping at least one column for content on narrow widths. */
export function resolveOutputPad(width: number, outputPad: number | undefined): number {
  const safeWidth = normalizeWidth(width);
  const pad = normalizeOutputPad(outputPad);
  return pad > 0 && safeWidth > pad * 2 ? pad : 0;
}

/** Prefix non-empty rendered lines with horizontal output padding. */
export function padOutputLines(
  lines: readonly string[],
  width: number,
  outputPad: number | undefined,
): string[] {
  const pad = resolveOutputPad(width, outputPad);
  if (pad === 0 || lines.length === 0) return [...lines];
  const left = pad < PAD_SPACES.length ? PAD_SPACES[pad]! : " ".repeat(pad);
  const out = new Array<string>(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    out[i] = line.length > 0 ? `${left}${line}` : "";
  }
  return out;
}

/**
 * Verified single-cell BMP UI glyphs outside the box-drawing/block/Braille blocks
 * that always form standalone width-1 grapheme clusters in host `pi-tui`.
 * Stored in a 256-byte bitset for U+2000..U+27FF so lookups execute in O(1).
 */
const UI_GLYPH_BITS = new Uint8Array(256);
for (const code of [
  0x2013, 0x2014, 0x2022, 0x2026, 0x2039, 0x203a,
  0x2190, 0x2191, 0x2192, 0x2193, 0x21af, 0x21b5,
  0x2219, 0x2234, 0x2248, 0x2298, 0x22c5, 0x22ee, 0x22ef,
  0x2387, 0x23bf, 0x23f5,
  0x25aa, 0x25ab, 0x25b0, 0x25b1, 0x25b4, 0x25b6, 0x25b8, 0x25b9,
  0x25bc, 0x25be, 0x25c6, 0x25c7, 0x25c9, 0x25cb, 0x25cf, 0x25e6,
  0x2713, 0x2714, 0x2715, 0x2716, 0x2717, 0x2718, 0x2722, 0x2726,
  0x2727, 0x2733, 0x2736, 0x273b, 0x273d, 0x276f,
]) {
  const idx = code - 0x2000;
  UI_GLYPH_BITS[idx >> 3] = (UI_GLYPH_BITS[idx >> 3] ?? 0) | (1 << (idx & 7));
}

function isSingleCellUiGlyph(code: number): boolean {
  if (code >= 0x2000 && code <= 0x27ff) {
    const idx = code - 0x2000;
    return (UI_GLYPH_BITS[idx >> 3]! & (1 << (idx & 7))) !== 0;
  }
  return code === 0x00b7 || code === 0x00d7 || code === 0x03c0 || code === 0xe0a0;
}

function isSingleCellNonAsciiFastChar(code: number): boolean {
  if (code >= 0x2500 && code <= 0x259f) return true;
  if (code >= 0x2800 && code <= 0x28ff) return true;
  return isSingleCellUiGlyph(code);
}

/** Verified standalone BMP CJK / fullwidth characters that always occupy 2 cells in host `pi-tui`. */
function isWideCjkFastChar(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0x3000 && code <= 0x3029)
    || (code >= 0xff01 && code <= 0xff60)
  );
}

/** Same as single-cell fast chars minus U+00B7 (which matches host `cjkBreakRegex`). */
function isSingleCellWrapChar(code: number): boolean {
  if (code >= 0x20 && code <= 0x7e) return true;
  if (code === 0x00b7) return false;
  if (code >= 0x2500 && code <= 0x259f) return true;
  if (code >= 0x2800 && code <= 0x28ff) return true;
  return isSingleCellUiGlyph(code);
}

/** CSI final bytes that the host `truncateToWidth` recognizes as the end of a sequence. */
function isHostCsiFinalByte(code: number): boolean {
  return code === 0x6d || code === 0x47 || code === 0x4b || code === 0x48 || code === 0x4a;
}

/** Exact length of an ANSI/OSC/APC sequence recognized by host `pi-tui`, or 0 if none. */
export function hostAnsiCodeLength(str: string, pos: number): number {
  const len = str.length;
  if (pos >= len || str.charCodeAt(pos) !== 0x1b) return 0;
  const next = str.charCodeAt(pos + 1);
  if (next === 0x5b) {
    for (let j = pos + 2; j < len; j++) {
      const c = str.charCodeAt(j);
      if (isHostCsiFinalByte(c)) return j + 1 - pos;
    }
    return 0;
  }
  if (next === 0x5d || next === 0x5f) {
    for (let j = pos + 2; j < len; j++) {
      const c = str.charCodeAt(j);
      if (c === 0x07) return j + 1 - pos;
      if (c === 0x1b && j + 1 < len && str.charCodeAt(j + 1) === 0x5c) return j + 2 - pos;
    }
    return 0;
  }
  return 0;
}

/** Chunk-sliced equivalent of host `stripTerminalSequences` without char-by-char concatenation. */
export function stripTerminalSequencesFast(text: string): string {
  let esc = text.indexOf("\x1b");
  if (esc === -1) return text;
  const len = text.length;
  let out = "";
  let dirty = false;
  let copyFrom = 0;
  while (esc !== -1) {
    let seqLen = 0;
    if (esc + 1 < len) {
      const next = text.charCodeAt(esc + 1);
      if (next === 0x5b) {
        for (let j = esc + 2; j < len; j++) {
          const c = text.charCodeAt(j);
          if (c === 0x6d || c === 0x47 || c === 0x4b || c === 0x48 || c === 0x4a) {
            seqLen = j + 1 - esc;
            break;
          }
        }
      } else if (next === 0x5d || next === 0x5f) {
        seqLen = hostAnsiCodeLength(text, esc);
      }
    }
    if (seqLen > 0) {
      dirty = true;
      if (esc > copyFrom) out += text.slice(copyFrom, esc);
      esc += seqLen;
      copyFrom = esc;
    } else {
      esc++;
    }
    esc = text.indexOf("\x1b", esc);
  }
  if (!dirty) return text;
  return copyFrom < len ? out + text.slice(copyFrom) : out;
}

/** Skip a strict CSI (parameter/intermediate + host final byte) or APC sequence, returning end index or -1. */
function skipFastCsiOrApc(text: string, i: number, length: number): number {
  if (i + 1 >= length) return -1;
  const introducer = text.charCodeAt(i + 1);
  if (introducer === 0x5b) {
    let j = i + 2;
    while (j < length) {
      const byte = text.charCodeAt(j);
      if (byte >= 0x20 && byte <= 0x3f) {
        j++;
        continue;
      }
      if (byte >= 0x40 && byte <= 0x7e && isHostCsiFinalByte(byte)) return j + 1;
      return -1;
    }
    return -1;
  }
  if (introducer === 0x5f) {
    let j = i + 2;
    while (j < length) {
      const byte = text.charCodeAt(j);
      if (byte === 0x07) return j + 1;
      if (byte === 0x1b && j + 1 < length && text.charCodeAt(j + 1) === 0x5c) return j + 2;
      j++;
    }
    return -1;
  }
  return -1;
}

/**
 * Visible width of a line made only of printable ASCII, box-drawing/block/Braille and known
 * single-cell UI glyphs, SGR-style CSI sequences and APC sequences; -1 for anything else.
 *
 * Every accepted unit forms its own grapheme cluster with a fixed width of one cell, and escape
 * sequences are parsed exactly like the host, so a non-negative result always equals the width the
 * host `visibleWidth`/`truncateToWidth` measures. Callers fall back to the host for -1.
 */
function fastAnsiWidth(text: string, maxWidth: number): number {
  let width = 0;
  let i = 0;
  const length = text.length;
  while (i < length) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      const runStart = i;
      i++;
      while (i < length) {
        const c = text.charCodeAt(i);
        if (c >= 0x20 && c <= 0x7e) i++;
        else break;
      }
      width += i - runStart;
      if (width > maxWidth) return -1;
      continue;
    }
    if (code === 0x1b) {
      if (i + 1 >= length) return -1;
      const introducer = text.charCodeAt(i + 1);
      if (introducer === 0x5b) {
        let j = i + 2;
        while (j < length) {
          const byte = text.charCodeAt(j);
          if (byte >= 0x20 && byte <= 0x3f) {
            j++;
            continue;
          }
          if (byte === 0x6d || byte === 0x47 || byte === 0x4b || byte === 0x48 || byte === 0x4a) {
            i = j + 1;
            break;
          }
          return -1;
        }
        if (j >= length) return -1;
        continue;
      }
      const next = skipFastCsiOrApc(text, i, length);
      if (next < 0) return -1;
      i = next;
      continue;
    }
    if (isSingleCellNonAsciiFastChar(code)) {
      if (++width > maxWidth) return -1;
      i++;
      continue;
    }
    if (isWideCjkFastChar(code)) {
      width += 2;
      if (width > maxWidth) return -1;
      i++;
      continue;
    }
    return -1;
  }
  return width;
}

/** Exact visible width for fast single-cell/CJK/CSI/APC strings, or -1 if host `visibleWidth` is needed. */
export function fastVisibleWidth(text: string): number {
  return fastAnsiWidth(text, Number.MAX_SAFE_INTEGER);
}

/** Measure exact visible width using the fast path before falling back to host `visibleWidth`. */
export function measureVisibleWidth(text: string): number {
  const fast = fastAnsiWidth(text, Number.MAX_SAFE_INTEGER);
  return fast >= 0 ? fast : visibleWidth(text);
}

function measureWidth(text: string): number {
  const fast = fastAnsiWidth(text, Number.MAX_SAFE_INTEGER);
  return fast >= 0 ? fast : visibleWidth(text);
}

function fastEllipsisWidth(ellipsis: string, maxWidth: number): number {
  if (ellipsis.length === 0) return 0;
  if (ellipsis === "…") return 1;
  if (ellipsis === "...") return 3;
  return fastAnsiWidth(ellipsis, maxWidth);
}

export function fitToWidth(
  text: string,
  width: number,
  options?: FitToWidthOptions,
): string {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0) return "";
  const pad = options?.pad ?? false;
  const length = text.length;
  if (length === 0) return pad ? " ".repeat(safeWidth) : "";

  const ellipsis = options?.ellipsis ?? "";
  const ellipsisWidth = fastEllipsisWidth(ellipsis, safeWidth);
  if (ellipsisWidth >= 0 && ellipsisWidth < safeWidth) {
    const targetWidth = safeWidth - ellipsisWidth;
    // Fused leading printable-ASCII scan: handles plain-ASCII fits & truncations in one pass
    // and hands off to the general loop at `i` without re-scanning the ASCII prefix.
    const asciiLimit = length <= safeWidth ? length : safeWidth + 1;
    let i = 0;
    while (i < asciiLimit) {
      const c = text.charCodeAt(i);
      if (c >= 0x20 && c <= 0x7e) i++;
      else break;
    }
    if (i > safeWidth) {
      const prefix = text.slice(0, targetWidth);
      return ellipsis.length > 0
        ? `${prefix}\x1b[0m${ellipsis}\x1b[0m`
        : `${prefix}\x1b[0m`;
    }
    if (i === length) {
      return pad && length < safeWidth ? text + " ".repeat(safeWidth - length) : text;
    }

    let visible = i;
    let prefixEnd = i >= targetWidth ? targetWidth : 0;
    let fallback = false;
    while (i < length) {
      const code = text.charCodeAt(i);
      if (code >= 0x20 && code <= 0x7e) {
        const runStart = i;
        i++;
        while (i < length) {
          const c = text.charCodeAt(i);
          if (c >= 0x20 && c <= 0x7e) i++;
          else break;
        }
        const nextVis = visible + (i - runStart);
        if (nextVis >= targetWidth) {
          if (visible < targetWidth) {
            prefixEnd = runStart + (targetWidth - visible);
          }
          if (nextVis > safeWidth) {
            const prefix = text.slice(0, prefixEnd);
            return ellipsis.length > 0
              ? `${prefix}\x1b[0m${ellipsis}\x1b[0m`
              : `${prefix}\x1b[0m`;
          }
        }
        visible = nextVis;
        continue;
      }
      if (code === 0x1b) {
        if (i + 1 >= length) {
          fallback = true;
          break;
        }
        const introducer = text.charCodeAt(i + 1);
        if (introducer === 0x5b) {
          let j = i + 2;
          let matched = false;
          while (j < length) {
            const byte = text.charCodeAt(j);
            if (byte >= 0x20 && byte <= 0x3f) {
              j++;
              continue;
            }
            if (byte === 0x6d || byte === 0x47 || byte === 0x4b || byte === 0x48 || byte === 0x4a) {
              i = j + 1;
              matched = true;
            }
            break;
          }
          if (!matched) {
            fallback = true;
            break;
          }
          continue;
        }
        const next = skipFastCsiOrApc(text, i, length);
        if (next < 0) {
          fallback = true;
          break;
        }
        i = next;
        continue;
      }
      if (isSingleCellNonAsciiFastChar(code)) {
        visible++;
        i++;
        if (visible >= targetWidth) {
          if (visible === targetWidth) {
            prefixEnd = i;
          } else if (visible > safeWidth) {
            const prefix = text.slice(0, prefixEnd);
            return ellipsis.length > 0
              ? `${prefix}\x1b[0m${ellipsis}\x1b[0m`
              : `${prefix}\x1b[0m`;
          }
        }
        continue;
      }
      if (isWideCjkFastChar(code)) {
        const nextVis = visible + 2;
        if (visible < targetWidth && nextVis > targetWidth) {
          // Wide char straddles targetWidth (requires keptWidth padding edge case): defer to host.
          fallback = true;
          break;
        }
        visible = nextVis;
        i++;
        if (visible === targetWidth) {
          prefixEnd = i;
        } else if (visible > safeWidth) {
          const prefix = text.slice(0, prefixEnd);
          return ellipsis.length > 0
            ? `${prefix}\x1b[0m${ellipsis}\x1b[0m`
            : `${prefix}\x1b[0m`;
        }
        continue;
      }
      fallback = true;
      break;
    }
    if (!fallback) {
      return pad && visible < safeWidth ? text + " ".repeat(safeWidth - visible) : text;
    }
  } else {
    // Still fast-path already-fitting lines even when ellipsisWidth >= safeWidth.
    const fastWidth = fastAnsiWidth(text, safeWidth);
    if (fastWidth >= 0) {
      return pad && fastWidth < safeWidth
        ? text + " ".repeat(safeWidth - fastWidth)
        : text;
    }
  }

  return truncateToWidth(text, safeWidth, ellipsis, pad);
}

function trimTrailingSpaces(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0x20) end--;
  return end === text.length ? text : text.slice(0, end);
}

/** Fast plain-text word wrapper matching host `wrapSingleLine` with one slice per emitted row. */
function wrapPlainSingleLine(line: string, width: number): string[] {
  const wrapped: string[] = [];
  let rowStart = -1;
  let rowEnd = -1;
  let i = 0;
  const len = line.length;
  while (i < len) {
    const isSpace = line.charCodeAt(i) === 0x20;
    const start = i;
    if (isSpace) {
      while (i < len && line.charCodeAt(i) === 0x20) i++;
    } else {
      while (i < len && line.charCodeAt(i) !== 0x20) i++;
    }
    const tokLen = i - start;
    if (!isSpace && tokLen > width) {
      if (rowStart !== -1) {
        let end = rowEnd;
        while (end > rowStart && line.charCodeAt(end - 1) === 0x20) end--;
        wrapped.push(line.slice(rowStart, end));
        rowStart = -1;
        rowEnd = -1;
      }
      let pos = start;
      while (i - pos > width) {
        wrapped.push(line.slice(pos, pos + width));
        pos += width;
      }
      rowStart = pos;
      rowEnd = i;
      continue;
    }
    const curLen = rowStart === -1 ? 0 : rowEnd - rowStart;
    if (curLen + tokLen > width && curLen > 0) {
      let end = rowEnd;
      while (end > rowStart && line.charCodeAt(end - 1) === 0x20) end--;
      wrapped.push(line.slice(rowStart, end));
      if (isSpace) {
        rowStart = -1;
        rowEnd = -1;
      } else {
        rowStart = start;
        rowEnd = i;
      }
    } else if (rowStart === -1) {
      rowStart = start;
      rowEnd = i;
    } else {
      rowEnd = i;
    }
  }
  if (rowStart !== -1) {
    let end = rowEnd;
    while (end > rowStart && line.charCodeAt(end - 1) === 0x20) end--;
    wrapped.push(line.slice(rowStart, end));
  }
  return wrapped.length > 0 ? wrapped : [""];
}

function countWrappedPlainSingleLine(line: string, width: number): number {
  let rows = 0;
  let curLen = 0;
  let i = 0;
  const len = line.length;
  while (i < len) {
    const isSpace = line.charCodeAt(i) === 0x20;
    const start = i;
    if (isSpace) {
      while (i < len && line.charCodeAt(i) === 0x20) i++;
    } else {
      while (i < len && line.charCodeAt(i) !== 0x20) i++;
    }
    const tokLen = i - start;
    if (!isSpace && tokLen > width) {
      if (curLen > 0) {
        rows++;
        curLen = 0;
      }
      const fullChunks = Math.floor((tokLen - 1) / width);
      rows += fullChunks;
      curLen = tokLen - fullChunks * width;
      continue;
    }
    if (curLen + tokLen > width && curLen > 0) {
      rows++;
      curLen = isSpace ? 0 : tokLen;
    } else {
      curLen += tokLen;
    }
  }
  if (curLen > 0) rows++;
  return rows > 0 ? rows : 1;
}

/** Check for strict CSI SGR sequence `\x1b[[\d;]*m`, returning index after `m` or -1. */
function scanSgrSequenceEnd(text: string, pos: number, len: number): number {
  if (pos + 2 >= len || text.charCodeAt(pos) !== 0x1b || text.charCodeAt(pos + 1) !== 0x5b) {
    return -1;
  }
  let j = pos + 2;
  while (j < len) {
    const c = text.charCodeAt(j);
    if ((c >= 0x30 && c <= 0x39) || c === 0x3b) {
      j++;
      continue;
    }
    return c === 0x6d ? j + 1 : -1;
  }
  return -1;
}

const FLAG_BOLD = 1;
const FLAG_DIM = 2;
const FLAG_ITALIC = 4;
const FLAG_UNDERLINE = 8;
const FLAG_BLINK = 16;
const FLAG_INVERSE = 32;
const FLAG_HIDDEN = 64;
const FLAG_STRIKETHROUGH = 128;

/** Allocation-free SGR state tracker matching host `AnsiCodeTracker` for CSI SGR sequences. */
class FastSgrTracker {
  private flags = 0;
  private fgColor: string | null = null;
  private bgColor: string | null = null;

  reset(): void {
    this.flags = 0;
    this.fgColor = null;
    this.bgColor = null;
  }

  /** Process parameters of `\x1b[<params>m` located in `text.slice(paramStart, paramEnd)`. */
  processParams(text: string, paramStart: number, paramEnd: number): void {
    if (paramStart === paramEnd) {
      this.reset();
      return;
    }
    if (paramEnd - paramStart === 1 && text.charCodeAt(paramStart) === 0x30) {
      this.reset();
      return;
    }

    let i = paramStart;
    while (i <= paramEnd) {
      // Parse one semicolon-delimited numeric parameter.
      const segStart = i;
      let code = 0;
      let digits = 0;
      while (i < paramEnd && text.charCodeAt(i) !== 0x3b) {
        code = code * 10 + (text.charCodeAt(i) - 0x30);
        digits++;
        i++;
      }
      const segEnd = i;
      const hasMore = i < paramEnd;
      if (hasMore) i++; // skip ';'
      if (digits === 0) {
        if (!hasMore) break;
        continue;
      }

      if ((code === 38 || code === 48) && hasMore) {
        // Check for 38;5;N / 48;5;N or 38;2;R;G;B / 48;2;R;G;B matching host AnsiCodeTracker.
        const modeStart = i;
        let modeEnd = modeStart;
        while (modeEnd < paramEnd && text.charCodeAt(modeEnd) !== 0x3b) modeEnd++;
        if (modeEnd - modeStart === 1 && modeEnd < paramEnd) {
          const modeChar = text.charCodeAt(modeStart);
          if (modeChar === 0x35) {
            // 256-color: consume 1 more param
            let p2End = modeEnd + 1;
            while (p2End < paramEnd && text.charCodeAt(p2End) !== 0x3b) p2End++;
            const colorCode = text.slice(segStart, p2End);
            if (code === 38) this.fgColor = colorCode;
            else this.bgColor = colorCode;
            if (p2End >= paramEnd) break;
            i = p2End + 1;
            continue;
          }
          if (modeChar === 0x32) {
            // Truecolor: consume 3 more params
            let cursor = modeEnd + 1;
            let count = 0;
            let lastEnd = cursor;
            while (count < 3) {
              while (cursor < paramEnd && text.charCodeAt(cursor) !== 0x3b) cursor++;
              lastEnd = cursor;
              count++;
              if (count < 3) {
                if (cursor >= paramEnd) break;
                cursor++;
              }
            }
            if (count === 3) {
              const colorCode = text.slice(segStart, lastEnd);
              if (code === 38) this.fgColor = colorCode;
              else this.bgColor = colorCode;
              if (lastEnd >= paramEnd) break;
              i = lastEnd + 1;
              continue;
            }
          }
        }
      }

      switch (code) {
        case 0: this.reset(); break;
        case 1: this.flags |= FLAG_BOLD; break;
        case 2: this.flags |= FLAG_DIM; break;
        case 3: this.flags |= FLAG_ITALIC; break;
        case 4: this.flags |= FLAG_UNDERLINE; break;
        case 5: this.flags |= FLAG_BLINK; break;
        case 7: this.flags |= FLAG_INVERSE; break;
        case 8: this.flags |= FLAG_HIDDEN; break;
        case 9: this.flags |= FLAG_STRIKETHROUGH; break;
        case 21: this.flags &= ~FLAG_BOLD; break;
        case 22: this.flags &= ~(FLAG_BOLD | FLAG_DIM); break;
        case 23: this.flags &= ~FLAG_ITALIC; break;
        case 24: this.flags &= ~FLAG_UNDERLINE; break;
        case 25: this.flags &= ~FLAG_BLINK; break;
        case 27: this.flags &= ~FLAG_INVERSE; break;
        case 28: this.flags &= ~FLAG_HIDDEN; break;
        case 29: this.flags &= ~FLAG_STRIKETHROUGH; break;
        case 39: this.fgColor = null; break;
        case 49: this.bgColor = null; break;
        default:
          if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
            this.fgColor = String(code);
          } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
            this.bgColor = String(code);
          }
          break;
      }

      if (!hasMore || segEnd >= paramEnd) break;
    }
  }

  processText(text: string): void {
    let esc = text.indexOf("\x1b");
    const len = text.length;
    while (esc !== -1) {
      const end = scanSgrSequenceEnd(text, esc, len);
      if (end > 0) {
        this.processParams(text, esc + 2, end - 1);
        esc = text.indexOf("\x1b", end);
      } else {
        esc = text.indexOf("\x1b", esc + 1);
      }
    }
  }

  getActiveCodes(): string {
    const f = this.flags;
    const fg = this.fgColor;
    const bg = this.bgColor;
    if (f === 0) {
      if (fg === null) return bg === null ? "" : `\x1b[${bg}m`;
      return bg === null ? `\x1b[${fg}m` : `\x1b[${fg};${bg}m`;
    }
    let body = "";
    if (f & FLAG_BOLD) body = "1";
    if (f & FLAG_DIM) body = body ? `${body};2` : "2";
    if (f & FLAG_ITALIC) body = body ? `${body};3` : "3";
    if (f & FLAG_UNDERLINE) body = body ? `${body};4` : "4";
    if (f & FLAG_BLINK) body = body ? `${body};5` : "5";
    if (f & FLAG_INVERSE) body = body ? `${body};7` : "7";
    if (f & FLAG_HIDDEN) body = body ? `${body};8` : "8";
    if (f & FLAG_STRIKETHROUGH) body = body ? `${body};9` : "9";
    if (fg !== null) body = body ? `${body};${fg}` : fg;
    if (bg !== null) body = body ? `${body};${bg}` : bg;
    return body ? `\x1b[${body}m` : "";
  }

  getLineEndReset(): string {
    const f = this.flags & (FLAG_UNDERLINE | FLAG_STRIKETHROUGH);
    if (f === 0) return "";
    if (f === FLAG_UNDERLINE) return "\x1b[24m";
    if (f === FLAG_STRIKETHROUGH) return "\x1b[29m";
    return "\x1b[24m\x1b[29m";
  }
}

function extractSgrCodesOnly(token: string): string {
  let result = "";
  let esc = token.indexOf("\x1b");
  const len = token.length;
  while (esc !== -1) {
    const end = scanSgrSequenceEnd(token, esc, len);
    if (end > 0) {
      result += token.slice(esc, end);
      esc = token.indexOf("\x1b", end);
    } else {
      esc = token.indexOf("\x1b", esc + 1);
    }
  }
  return result;
}

let sharedSgrTracker: FastSgrTracker | undefined;

/**
 * Zero-allocation visual row counter for CSI-SGR single lines matching `wrapSgrSingleLine(line, width).length`.
 * Returns -1 when non-SGR escapes, non-fast chars, or edge-case ANSI-only trailing space wraps need full wrapping.
 */
function countWrappedSgrSingleLine(line: string, width: number): number {
  const len = line.length;
  let rows = 0;
  let curVis = 0;
  let curNonEmpty = false;
  let afterSpaceWrap = false;
  let tokWidth = 0;
  let tokIsSpace = false;
  let hasTok = false;
  let i = 0;

  const commitToken = (isSpace: boolean, tWidth: number): boolean => {
    if (!isSpace && tWidth > width) {
      // After a whitespace wrap, active SGR codes leave `currentLine.length > 0` in `wrapSgrSingleLine`,
      // which emits an ANSI-only line before breaking the long word; defer that edge case to full wrap.
      if (afterSpaceWrap) return false;
      if (curNonEmpty) {
        rows++;
        curVis = 0;
        curNonEmpty = false;
      }
      const fullChunks = Math.floor((tWidth - 1) / width);
      rows += fullChunks;
      curVis = tWidth - fullChunks * width;
      curNonEmpty = true;
      return true;
    }
    const totalNeeded = curVis + tWidth;
    if (totalNeeded > width && curVis > 0) {
      rows++;
      if (isSpace) {
        curVis = 0;
        curNonEmpty = false;
        afterSpaceWrap = true;
      } else {
        curVis = tWidth;
        curNonEmpty = true;
        afterSpaceWrap = false;
      }
      return true;
    }
    if (isSpace && totalNeeded > width) {
      return false;
    }
    curVis += tWidth;
    curNonEmpty = true;
    afterSpaceWrap = false;
    return true;
  };

  while (i < len) {
    const c = line.charCodeAt(i);
    if (c === 0x1b) {
      const end = scanSgrSequenceEnd(line, i, len);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (!(c >= 0x20 && c <= 0x7e) && !isSingleCellWrapChar(c)) return -1;

    const isSpace = c === 0x20;
    const runStart = i;
    i++;
    if (isSpace) {
      while (i < len && line.charCodeAt(i) === 0x20) i++;
    } else {
      while (i < len) {
        const ch = line.charCodeAt(i);
        if (ch === 0x20 || ch === 0x1b) break;
        if (!(ch >= 0x20 && ch <= 0x7e) && !isSingleCellWrapChar(ch)) return -1;
        i++;
      }
    }

    if (hasTok && tokIsSpace !== isSpace) {
      if (!commitToken(tokIsSpace, tokWidth)) return -1;
      tokWidth = 0;
    }
    tokIsSpace = isSpace;
    tokWidth += i - runStart;
    hasTok = true;
  }

  if (hasTok) {
    if (!commitToken(tokIsSpace, tokWidth)) return -1;
  }
  if (afterSpaceWrap) return -1;
  if (curNonEmpty) rows++;
  return rows > 0 ? rows : 1;
}

/**
 * Fast ANSI-SGR single-line wrapper matching host `wrapSingleLine` + `breakLongWord` byte-for-byte.
 * Returns `null` if any non-SGR escape or non-fast character requires host `wrapTextWithAnsi`.
 */
function wrapSgrSingleLine(line: string, width: number): string[] | null {
  const len = line.length;
  const tokTexts: string[] = [];
  const tokWidths: number[] = [];
  const tokSpaces: boolean[] = [];
  const tokAnsi: boolean[] = [];

  let tokStart = -1;
  let tokEnd = -1;
  let currentWidth = 0;
  let currentIsSpace = false;
  let currentHasAnsi = false;
  let pendingStart = -1;
  let totalVisible = 0;
  let i = 0;

  while (i < len) {
    const c = line.charCodeAt(i);
    if (c === 0x1b) {
      const end = scanSgrSequenceEnd(line, i, len);
      if (end < 0) return null;
      if (pendingStart === -1) pendingStart = i;
      i = end;
      continue;
    }
    if (!(c >= 0x20 && c <= 0x7e) && !isSingleCellWrapChar(c)) return null;

    const isSpace = c === 0x20;
    const runStart = i;
    i++;
    if (isSpace) {
      while (i < len && line.charCodeAt(i) === 0x20) i++;
    } else {
      while (i < len) {
        const ch = line.charCodeAt(i);
        if (ch === 0x20 || ch === 0x1b) break;
        if (!(ch >= 0x20 && ch <= 0x7e) && !isSingleCellWrapChar(ch)) return null;
        i++;
      }
    }

    const runLen = i - runStart;
    totalVisible += runLen;

    if (tokStart === -1) {
      tokStart = pendingStart !== -1 ? pendingStart : runStart;
      tokEnd = i;
      currentIsSpace = isSpace;
      currentHasAnsi = pendingStart !== -1;
      currentWidth = runLen;
      pendingStart = -1;
    } else if (currentIsSpace !== isSpace) {
      tokTexts.push(line.slice(tokStart, tokEnd));
      tokWidths.push(currentWidth);
      tokSpaces.push(currentIsSpace);
      tokAnsi.push(currentHasAnsi);
      tokStart = pendingStart !== -1 ? pendingStart : runStart;
      tokEnd = i;
      currentIsSpace = isSpace;
      currentHasAnsi = pendingStart !== -1;
      currentWidth = runLen;
      pendingStart = -1;
    } else {
      if (pendingStart !== -1) {
        currentHasAnsi = true;
        pendingStart = -1;
      }
      tokEnd = i;
      currentWidth += runLen;
    }
  }

  if (totalVisible <= width) {
    return [line];
  }

  if (tokStart !== -1) {
    if (pendingStart !== -1) {
      tokEnd = len;
      currentHasAnsi = true;
    }
    tokTexts.push(line.slice(tokStart, tokEnd));
    tokWidths.push(currentWidth);
    tokSpaces.push(currentIsSpace);
    tokAnsi.push(currentHasAnsi);
  }

  const wrapped: string[] = [];
  const tracker = (sharedSgrTracker ??= new FastSgrTracker());
  tracker.reset();
  let currentLine = "";
  let currentVisibleLength = 0;

  for (let t = 0; t < tokTexts.length; t++) {
    const token = tokTexts[t]!;
    const tokenVisibleLength = tokWidths[t]!;
    const isWhitespace = tokSpaces[t]!;
    const hasAnsi = tokAnsi[t]!;

    if (tokenVisibleLength > width && !isWhitespace) {
      if (currentLine.length > 0) {
        currentLine = trimTrailingSpaces(currentLine);
        const lineEndReset = tracker.getLineEndReset();
        if (lineEndReset) currentLine += lineEndReset;
        wrapped.push(currentLine);
        currentLine = "";
        currentVisibleLength = 0;
      }

      // Inline fast `breakLongWord` for single-cell + SGR token.
      let chunk = tracker.getActiveCodes();
      let chunkWidth = 0;
      let pos = 0;
      const tLen = token.length;
      while (pos < tLen) {
        if (token.charCodeAt(pos) === 0x1b) {
          const end = scanSgrSequenceEnd(token, pos, tLen);
          chunk += token.slice(pos, end);
          tracker.processParams(token, pos + 2, end - 1);
          pos = end;
          continue;
        }
        if (chunkWidth >= width) {
          const lineEndReset = tracker.getLineEndReset();
          if (lineEndReset) chunk += lineEndReset;
          wrapped.push(chunk);
          chunk = tracker.getActiveCodes();
          chunkWidth = 0;
        }
        const avail = width - chunkWidth;
        const nextEsc = token.indexOf("\x1b", pos);
        const runEnd = nextEsc === -1 ? tLen : nextEsc;
        const take = Math.min(avail, runEnd - pos);
        chunk += token.slice(pos, pos + take);
        chunkWidth += take;
        pos += take;
      }
      currentLine = chunk;
      currentVisibleLength = chunkWidth;
      continue;
    }

    const totalNeeded = currentVisibleLength + tokenVisibleLength;
    if (totalNeeded > width && currentVisibleLength > 0) {
      let lineToWrap = trimTrailingSpaces(currentLine);
      if (isWhitespace) {
        if (hasAnsi) {
          lineToWrap += extractSgrCodesOnly(token);
          tracker.processText(token);
        }
      }
      const lineEndReset = tracker.getLineEndReset();
      if (lineEndReset) lineToWrap += lineEndReset;
      wrapped.push(lineToWrap);
      if (isWhitespace) {
        currentLine = tracker.getActiveCodes();
        currentVisibleLength = 0;
        continue;
      }
      currentLine = tracker.getActiveCodes() + token;
      currentVisibleLength = tokenVisibleLength;
    } else if (isWhitespace && totalNeeded > width && hasAnsi) {
      currentLine += extractSgrCodesOnly(token);
    } else {
      currentLine += token;
      currentVisibleLength += tokenVisibleLength;
    }
    if (hasAnsi) tracker.processText(token);
  }

  if (currentLine.length > 0) {
    wrapped.push(currentLine);
  }
  if (wrapped.length === 0) return [""];
  for (let k = 0; k < wrapped.length; k++) {
    wrapped[k] = trimTrailingSpaces(wrapped[k]!);
  }
  return wrapped;
}

/**
 * Fast single-line word wrapper matching host `wrapTextWithAnsi(line, width)` byte-for-byte.
 * Avoids `AnsiCodeTracker`, regex SGR parsing, and `Intl.Segmenter` on fitting lines and
 * fast ASCII/UI-glyph/SGR lines; falls back to host `wrapTextWithAnsi` otherwise.
 */
export function wrapSingleLineFast(line: string, width: number): string[] {
  const len = line.length;
  if (len === 0) return [""];
  if (width < 1) return wrapTextWithAnsi(line, width);

  // Single-pass plain printable-ASCII fast path: handles both fitting and wrapping without extra scans.
  let asciiEnd = 0;
  while (asciiEnd < len) {
    const c = line.charCodeAt(asciiEnd);
    if (c >= 0x20 && c <= 0x7e) asciiEnd++;
    else break;
  }
  if (asciiEnd === len) {
    return len <= width ? [line] : wrapPlainSingleLine(line, width);
  }

  // Fast path: line already fits (also rejects embedded \n / \r since they are < 0x20).
  if (fastAnsiWidth(line, width) >= 0) {
    return [line];
  }

  // If the line contains line breaks, handle via multiline fast wrapper.
  if (line.includes("\n") || line.includes("\r")) {
    return wrapTextWithAnsiFast(line, width);
  }

  // Fast plain-text wrapping (no ANSI escapes).
  if (!line.includes("\x1b")) {
    let allFast = true;
    for (let i = asciiEnd; i < len; i++) {
      const c = line.charCodeAt(i);
      if (!(c >= 0x20 && c <= 0x7e) && !isSingleCellWrapChar(c)) {
        allFast = false;
        break;
      }
    }
    if (allFast) {
      return wrapPlainSingleLine(line, width);
    }
    return wrapTextWithAnsi(line, width);
  }

  // Fast CSI-SGR wrapping.
  const wrapped = wrapSgrSingleLine(line, width);
  return wrapped ?? wrapTextWithAnsi(line, width);
}

/**
 * Count the exact number of visual lines `wrapSingleLineFast(line, width)` would produce
 * without allocating wrapped strings for plain-text or CSI-SGR lines.
 */
export function countWrappedSingleLineFast(line: string, width: number): number {
  const len = line.length;
  if (len === 0) return 1;
  if (width >= 1) {
    let asciiEnd = 0;
    while (asciiEnd < len) {
      const c = line.charCodeAt(asciiEnd);
      if (c >= 0x20 && c <= 0x7e) asciiEnd++;
      else break;
    }
    if (asciiEnd === len) {
      return len <= width ? 1 : countWrappedPlainSingleLine(line, width);
    }
    if (fastAnsiWidth(line, width) >= 0) return 1;
    if (!line.includes("\n") && !line.includes("\r")) {
      if (!line.includes("\x1b")) {
        let allFast = true;
        for (let i = asciiEnd; i < len; i++) {
          const c = line.charCodeAt(i);
          if (!(c >= 0x20 && c <= 0x7e) && !isSingleCellWrapChar(c)) {
            allFast = false;
            break;
          }
        }
        if (allFast) return countWrappedPlainSingleLine(line, width);
      } else {
        const counted = countWrappedSgrSingleLine(line, width);
        if (counted >= 0) return counted;
      }
    }
  }
  const wrapped = wrapSingleLineFast(line, width);
  return wrapped.length > 0 ? wrapped.length : 1;
}

/**
 * Fast multiline ANSI-preserving word wrapper matching host `wrapTextWithAnsi(text, width)` byte-for-byte.
 */
export function wrapTextWithAnsiFast(text: string, width: number): string[] {
  if (!text) return [""];
  if (width < 1) return wrapTextWithAnsi(text, width);

  const hasNewline = text.includes("\n") || text.includes("\r");
  if (!hasNewline) {
    return wrapSingleLineFast(text, width);
  }

  const hasAnsi = text.includes("\x1b");
  if (!hasAnsi) {
    // Plain multiline text: no ANSI carry-over across lines.
    const result: string[] = [];
    let pos = 0;
    const len = text.length;
    while (pos <= len) {
      let end = pos;
      while (end < len) {
        const c = text.charCodeAt(end);
        if (c === 0x0a || c === 0x0d) break;
        end++;
      }
      const line = text.slice(pos, end);
      if (line.length === 0) {
        result.push("");
      } else if (fastAnsiWidth(line, width) >= 0) {
        result.push(line);
      } else {
        const wrapped = wrapSingleLineFast(line, width);
        for (let k = 0; k < wrapped.length; k++) result.push(wrapped[k]!);
      }
      if (end >= len) break;
      pos = text.charCodeAt(end) === 0x0d && end + 1 < len && text.charCodeAt(end + 1) === 0x0a
        ? end + 2
        : end + 1;
    }
    return result.length > 0 ? result : [""];
  }

  // ANSI multiline text: validate all chars/escapes are fast SGR before carrying FastSgrTracker.
  const len = text.length;
  for (let i = 0; i < len;) {
    const c = text.charCodeAt(i);
    if (c === 0x0a || c === 0x0d || isSingleCellWrapChar(c)) {
      i++;
      continue;
    }
    if (c === 0x1b) {
      const end = scanSgrSequenceEnd(text, i, len);
      if (end < 0) return wrapTextWithAnsi(text, width);
      i = end;
      continue;
    }
    return wrapTextWithAnsi(text, width);
  }

  const result: string[] = [];
  const tracker = new FastSgrTracker();
  let pos = 0;
  while (pos <= len) {
    let end = pos;
    while (end < len) {
      const c = text.charCodeAt(end);
      if (c === 0x0a || c === 0x0d) break;
      end++;
    }
    const inputLine = text.slice(pos, end);
    const prefix = result.length > 0 ? tracker.getActiveCodes() : "";
    const combined = prefix ? `${prefix}${inputLine}` : inputLine;
    if (!combined) {
      result.push("");
    } else if (fastAnsiWidth(combined, width) >= 0) {
      result.push(combined);
    } else {
      const wrapped = wrapSgrSingleLine(combined, width) ?? wrapTextWithAnsi(combined, width);
      for (let k = 0; k < wrapped.length; k++) result.push(wrapped[k]!);
    }
    if (inputLine.includes("\x1b")) tracker.processText(inputLine);
    if (end >= len) break;
    pos = text.charCodeAt(end) === 0x0d && end + 1 < len && text.charCodeAt(end + 1) === 0x0a
      ? end + 2
      : end + 1;
  }
  return result.length > 0 ? result : [""];
}

export function paintFittedBackground(
  fittedLine: string,
  backgroundAnsi: string,
  modifierAfterReset = "",
): string {
  let pos = fittedLine.indexOf("\x1b[");
  if (pos === -1) {
    return `${backgroundAnsi}${fittedLine}${BACKGROUND_RESET}`;
  }
  const len = fittedLine.length;
  let suffix: string | undefined;
  let out = "";
  let copyFrom = 0;
  while (pos !== -1) {
    let resetEnd = -1;
    if (pos + 2 < len) {
      const c2 = fittedLine.charCodeAt(pos + 2);
      if (c2 === 0x6d) {
        resetEnd = pos + 3; // \x1b[m
      } else if (c2 === 0x30 && pos + 3 < len && fittedLine.charCodeAt(pos + 3) === 0x6d) {
        resetEnd = pos + 4; // \x1b[0m
      }
    }
    if (resetEnd > 0) {
      if (suffix === undefined) {
        suffix = modifierAfterReset ? `${backgroundAnsi}${modifierAfterReset}` : backgroundAnsi;
      }
      out += fittedLine.slice(copyFrom, resetEnd) + suffix;
      copyFrom = resetEnd;
      pos = fittedLine.indexOf("\x1b[", resetEnd);
    } else {
      pos = fittedLine.indexOf("\x1b[", pos + 2);
    }
  }
  if (copyFrom === 0) {
    return `${backgroundAnsi}${fittedLine}${BACKGROUND_RESET}`;
  }
  return `${backgroundAnsi}${out}${fittedLine.slice(copyFrom)}${BACKGROUND_RESET}`;
}

export function paintBackground(
  line: string,
  width: number,
  backgroundAnsi: string,
  modifierAfterReset = "",
): string {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0) return "";

  const fitted = fitToWidth(line, safeWidth, PAD_OPTIONS);
  return paintFittedBackground(fitted, backgroundAnsi, modifierAfterReset);
}

/** Set a default text color while preserving nested colors and cursor attributes. */
export function paintForeground(text: string, foregroundAnsi: string): string {
  let pos = text.indexOf("\x1b[");
  if (pos === -1) {
    return `${foregroundAnsi}${text}\x1b[39m`;
  }
  const len = text.length;
  let out = "";
  let copyFrom = 0;
  while (pos !== -1) {
    let resetEnd = -1;
    if (pos + 2 < len) {
      const c2 = text.charCodeAt(pos + 2);
      if (c2 === 0x6d) {
        resetEnd = pos + 3; // \x1b[m
      } else if (c2 === 0x30 && pos + 3 < len && text.charCodeAt(pos + 3) === 0x6d) {
        resetEnd = pos + 4; // \x1b[0m
      } else if (
        c2 === 0x33
        && pos + 4 < len
        && text.charCodeAt(pos + 3) === 0x39
        && text.charCodeAt(pos + 4) === 0x6d
      ) {
        resetEnd = pos + 5; // \x1b[39m
      } else if (
        c2 === 0x32
        && pos + 7 < len
        && text.charCodeAt(pos + 3) === 0x32
        && text.charCodeAt(pos + 4) === 0x3b
        && text.charCodeAt(pos + 5) === 0x33
        && text.charCodeAt(pos + 6) === 0x39
        && text.charCodeAt(pos + 7) === 0x6d
      ) {
        resetEnd = pos + 8; // \x1b[22;39m
      }
    }
    if (resetEnd > 0) {
      out += text.slice(copyFrom, resetEnd) + foregroundAnsi;
      copyFrom = resetEnd;
      pos = text.indexOf("\x1b[", resetEnd);
    } else {
      pos = text.indexOf("\x1b[", pos + 2);
    }
  }
  if (copyFrom === 0) {
    return `${foregroundAnsi}${text}\x1b[39m`;
  }
  return `${foregroundAnsi}${out}${text.slice(copyFrom)}\x1b[39m`;
}

export function fitSegments(
  segments: readonly PrioritizedSegment[],
  width: number,
  separator: string,
): string {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0) return "";

  const active: Array<PrioritizedSegment & { index: number; width: number }> = [];
  let allFinitePriority = true;
  let totalSegmentWidth = 0;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!;
    if (segment.text.length === 0) continue;
    const segWidth = measureWidth(segment.text);
    if (!Number.isFinite(segment.priority)) allFinitePriority = false;
    totalSegmentWidth += segWidth;
    active.push({
      text: segment.text,
      priority: segment.priority,
      index,
      width: segWidth,
    });
  }
  if (active.length === 0) return "";

  const plainSeparator = separator.includes("\x1b")
    ? stripTerminalSequencesFast(separator)
    : separator;
  if (
    !(plainSeparator.startsWith(" ") && plainSeparator.endsWith(" "))
    || !allFinitePriority
  ) {
    return fitSegmentsWithExactJoins(active, safeWidth, separator);
  }

  if (active.length === 1) {
    return fitToWidth(active[0]!.text, safeWidth);
  }

  const separatorWidth = measureWidth(separator);
  let joinedWidth = totalSegmentWidth + separatorWidth * (active.length - 1);
  if (joinedWidth > safeWidth) {
    const removalOrder = [...active].sort((left, right) => (
      left.priority - right.priority || right.index - left.index
    ));
    const removed = new Set<number>();
    let remaining = active.length;
    for (let i = 0; i < removalOrder.length; i++) {
      if (remaining <= 1 || joinedWidth <= safeWidth) break;
      const segment = removalOrder[i]!;
      removed.add(segment.index);
      joinedWidth -= segment.width + separatorWidth;
      remaining -= 1;
    }
    let joined = "";
    let first = true;
    for (let i = 0; i < active.length; i++) {
      const segment = active[i]!;
      if (removed.has(segment.index)) continue;
      joined = first ? segment.text : `${joined}${separator}${segment.text}`;
      first = false;
    }
    return fitToWidth(joined, safeWidth);
  }

  let joined = active[0]!.text;
  for (let i = 1; i < active.length; i++) {
    joined += `${separator}${active[i]!.text}`;
  }
  return fitToWidth(joined, safeWidth);
}

function fitSegmentsWithExactJoins(
  segments: Array<PrioritizedSegment & { index: number }>,
  width: number,
  separator: string,
): string {
  const active = [...segments];
  const join = () => active
    .sort((left, right) => left.index - right.index)
    .map((segment) => segment.text)
    .join(separator);

  while (active.length > 1 && measureWidth(join()) > width) {
    let removableIndex = 0;
    for (let index = 1; index < active.length; index += 1) {
      const candidate = active[index]!;
      const current = active[removableIndex]!;
      if (
        candidate.priority < current.priority
        || (candidate.priority === current.priority && candidate.index > current.index)
      ) {
        removableIndex = index;
      }
    }
    active.splice(removableIndex, 1);
  }

  return fitToWidth(join(), width);
}

let cachedRawHome: string | undefined;
let cachedNormalizedHome = "";

function normalizeHomeDir(home: string): string {
  if (home === cachedRawHome) return cachedNormalizedHome;
  let end = home.length;
  while (end > 0) {
    const c = home.charCodeAt(end - 1);
    if (c === 0x2f || c === 0x5c) end--;
    else break;
  }
  cachedRawHome = home;
  cachedNormalizedHome = end === home.length ? home : home.slice(0, end);
  return cachedNormalizedHome;
}

export function formatHomePath(path: string, home = process.env.HOME): string {
  if (!home) return path;

  const normalizedHome = normalizeHomeDir(home);
  if (path === normalizedHome) return "~";
  const homeLen = normalizedHome.length;
  if (path.length > homeLen && path.startsWith(normalizedHome)) {
    const sep = path.charCodeAt(homeLen);
    if (sep === 0x2f || sep === 0x5c) {
      return `~${path.slice(homeLen)}`;
    }
  }
  return path;
}

export function formatContextLeft(usage: ContextPercent | undefined): string | undefined {
  if (!usage || usage.percent === null || !Number.isFinite(usage.percent)) {
    return undefined;
  }

  const left = Math.round(Math.max(0, Math.min(100, 100 - usage.percent)));
  return `Context ${left}% left`;
}

function isPlainSingleCellText(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (!(code >= 0x20 && code <= 0x7e) && !isSingleCellNonAsciiFastChar(code)) return false;
  }
  return true;
}

/** Keep the trailing graphemes of `text` that fit within `width` display columns without splitting clusters. */
export function keepEnd(text: string, width: number): string {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0 || text.length === 0) return "";
  if (isPlainSingleCellText(text)) {
    return text.length <= safeWidth ? text : text.slice(text.length - safeWidth);
  }
  const graphemes = Array.from(getGraphemeSegmenter().segment(text), (part) => part.segment);
  const kept: string[] = [];
  let used = 0;
  for (let index = graphemes.length - 1; index >= 0; index--) {
    const segment = graphemes[index]!;
    const segmentWidth = measureWidth(segment);
    if (used + segmentWidth > safeWidth) break;
    kept.push(segment);
    used += segmentWidth;
  }
  return kept.reverse().join("");
}

/** Shorten a slash-delimited path in the middle while preserving leading and trailing segments within `width`. */
export function middleEllipsis(path: string, width: number): string {
  const safeWidth = normalizeWidth(width);
  const plainFast = isPlainSingleCellText(path);
  const pathWidth = plainFast ? path.length : measureWidth(path);
  if (pathWidth <= safeWidth) return path;
  if (safeWidth <= 1) return safeWidth === 1 ? "…" : "";
  if (safeWidth < 8) return `…${keepEnd(path, safeWidth - 1)}`;

  const parts = path.split("/");
  let tail = parts.pop() ?? "";
  const head = parts.shift() ?? "";

  if (plainFast) {
    let tailLen = tail.length;
    let takeFrom = parts.length;
    const headPrefixLen = head.length + 3; // `${head}/…/`
    while (takeFrom > 0 && headPrefixLen + parts[takeFrom - 1]!.length + 1 + tailLen <= safeWidth) {
      takeFrom--;
      tailLen += parts[takeFrom]!.length + 1;
    }
    if (takeFrom < parts.length) {
      tail = `${parts.slice(takeFrom).join("/")}/${tail}`;
    }
    const joined = head ? `${head}/…/${tail}` : `…/${tail}`;
    const joinedWidth = head ? headPrefixLen + tailLen : 2 + tailLen;
    return joinedWidth <= safeWidth ? joined : `…${keepEnd(tail, safeWidth - 1)}`;
  }

  while (parts.length && measureWidth(`${head}/…/${parts.at(-1)}/${tail}`) <= safeWidth) {
    tail = `${parts.pop()}/${tail}`;
  }
  const joined = head ? `${head}/…/${tail}` : `…/${tail}`;
  return measureWidth(joined) <= safeWidth ? joined : `…${keepEnd(tail, safeWidth - 1)}`;
}
