import {
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

const BACKGROUND_RESET = "\x1b[49m";
const FULL_SGR_RESET = /\x1b\[(?:0)?m/g;
const TEXT_COLOR_RESET = /\x1b\[(?:0?|39|22;39)m/g;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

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
  const left = " ".repeat(pad);
  return lines.map((line) => (line.length > 0 ? `${left}${line}` : ""));
}

// Only standalone one-cell symbols emitted by the UI. Unknown clusters use Pi's segmenter.
const UI_GLYPHS = new Set(Array.from("–—•…‹›←↑→↓↯↵∙∴≈⊘⋅⋮⋯⎇⎿⏵▪▫▰▱▴▶▸▹▼▾◆◇◉○●◦✓✔✕✖✗✘✢✦✧✳✶✻✽❯·×π\ue0a0", ch => ch.charCodeAt(0)));

/** CSI final bytes that the host `truncateToWidth` recognizes as the end of a sequence. */
function isHostCsiFinalByte(code: number): boolean {
  return code === 0x6d || code === 0x47 || code === 0x4b || code === 0x48 || code === 0x4a;
}

interface Clip {
  limit: number;
  end: number;
  cells: number;
}

/**
 * Accept only known one- or two-cell code points and supported CSI/APC controls.
 * Return -1 on overflow or whenever Pi must measure the complete string.
 *
 * Every accepted unit forms its own grapheme cluster with a known cell width, and escape
 * sequences are parsed exactly like the host, so a non-negative result always equals the width the
 * host `truncateToWidth` measures. Callers fall back to the host for -1.
 */
function fastAnsiWidth(text: string, maxWidth: number, clip?: Clip): number {
  let width = 0;
  let i = 0;
  const length = text.length;
  while (i < length) {
    const code = text.charCodeAt(i);
    if (code !== 0x1b) {
      if ((code >= 0x20 && code <= 0x7e) || (code >= 0x2500 && code <= 0x259f) ||
          (code >= 0x2800 && code <= 0x28ff) || UI_GLYPHS.has(code)) {
        width++;
      } else if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3000 && code <= 0x3029) ||
                 (code >= 0xff01 && code <= 0xff60)) {
        width += 2;
      } else {
        return -1;
      }
      if (width > maxWidth) return -1;
      i++;
      // As in Pi, pending controls are kept only when followed by a visible cell.
      if (clip && width <= clip.limit) {
        clip.end = i;
        clip.cells = width;
      }
      continue;
    }
    if (i + 1 >= length) return -1;

    const introducer = text.charCodeAt(i + 1);
    if (introducer === 0x5b) {
      // CSI: parameter/intermediate bytes, then a final byte the host also stops at.
      let j = i + 2;
      while (j < length) {
        const byte = text.charCodeAt(j);
        if (byte >= 0x20 && byte <= 0x3f) {
          j++;
          continue;
        }
        if (byte >= 0x40 && byte <= 0x7e && isHostCsiFinalByte(byte)) break;
        return -1;
      }
      if (j >= length) return -1;
      i = j + 1;
      continue;
    }
    if (introducer === 0x5f) {
      // APC: terminated by BEL or ST; unclosed sequences go to the host.
      let j = i + 2;
      let end = -1;
      while (j < length) {
        const byte = text.charCodeAt(j);
        if (byte === 10 || byte === 13 || byte === 0x1b && text.charCodeAt(j + 1) !== 0x5c) return -1;
        if (byte === 0x07) {
          end = j + 1;
          break;
        }
        if (byte === 0x1b && j + 1 < length && text.charCodeAt(j + 1) === 0x5c) {
          end = j + 2;
          break;
        }
        j++;
      }
      if (end < 0) return -1;
      i = end;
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

/** Preserve Pi's wrapping and style carry for multi-line, overflowing or complex input. */
export function wrapTextWithAnsiFast(text: string, width: number): string[] {
  return fastAnsiWidth(text, width) >= 0 ? [text] : wrapTextWithAnsi(text, width);
}

export function fitToWidth(
  text: string,
  width: number,
  options: FitToWidthOptions = {},
): string {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0) return "";

  const ellipsis = options.ellipsis ?? "";
  // Keep Pi as the sole authority on complex clusters, hyperlinks and custom ellipses.
  // Stop scanning very long lines once overflow is clear.
  const clip = text.length <= 2048 && (ellipsis === "" || ellipsis === "…")
    ? { limit: safeWidth - ellipsis.length, end: 0, cells: 0 } : undefined;
  const cells = fastAnsiWidth(text, clip ? Infinity : safeWidth, clip);
  if (cells < 0) return truncateToWidth(text, safeWidth, ellipsis, options.pad ?? false);
  if (clip && cells > safeWidth) {
    const end = ellipsis ? "\x1b[0m…\x1b[0m" : "\x1b[0m";
    return text.slice(0, clip.end) + end + (options.pad ? " ".repeat(clip.limit - clip.cells) : "");
  }
  return options.pad && cells < safeWidth ? text + " ".repeat(safeWidth - cells) : text;
}

export function paintFittedBackground(
  fittedLine: string,
  backgroundAnsi: string,
  modifierAfterReset = "",
): string {
  if (!fittedLine.includes("\x1b[0m") && !fittedLine.includes("\x1b[m")) {
    return backgroundAnsi + fittedLine + BACKGROUND_RESET;
  }
  const backgroundSafe = fittedLine.replace(
    FULL_SGR_RESET,
    (reset) => `${reset}${backgroundAnsi}${modifierAfterReset}`,
  );
  return `${backgroundAnsi}${backgroundSafe}${BACKGROUND_RESET}`;
}

export function paintBackground(
  line: string,
  width: number,
  backgroundAnsi: string,
  modifierAfterReset = "",
): string {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0) return "";

  const fitted = fitToWidth(line, safeWidth, { pad: true });
  return paintFittedBackground(fitted, backgroundAnsi, modifierAfterReset);
}

/** Set a default text color while preserving nested colors and cursor attributes. */
export function paintForeground(text: string, foregroundAnsi: string): string {
  const restored = text.replace(TEXT_COLOR_RESET, reset => `${reset}${foregroundAnsi}`);
  return `${foregroundAnsi}${restored}\x1b[39m`;
}

export function fitSegments(
  segments: readonly PrioritizedSegment[],
  width: number,
  separator: string,
): string {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0) return "";

  const active = segments
    .map((segment, index) => ({
      ...segment,
      index,
      width: visibleWidth(segment.text),
    }))
    .filter((segment) => segment.text.length > 0);
  if (active.length === 0) return "";

  const plainSeparator = stripTerminalSequences(separator);
  if (
    !(plainSeparator.startsWith(" ") && plainSeparator.endsWith(" "))
    || active.some((segment) => !Number.isFinite(segment.priority))
  ) {
    return fitSegmentsWithExactJoins(active, safeWidth, separator);
  }

  const separatorWidth = visibleWidth(separator);
  let joinedWidth = active.reduce((total, segment) => total + segment.width, 0)
    + separatorWidth * Math.max(0, active.length - 1);
  if (active.length > 1 && joinedWidth > safeWidth) {
    const removalOrder = [...active].sort((left, right) => (
      left.priority - right.priority || right.index - left.index
    ));
    const removed = new Set<number>();
    let remaining = active.length;
    for (const segment of removalOrder) {
      if (remaining <= 1 || joinedWidth <= safeWidth) break;
      removed.add(segment.index);
      joinedWidth -= segment.width + separatorWidth;
      remaining -= 1;
    }
    const joined = active
      .filter((segment) => !removed.has(segment.index))
      .map((segment) => segment.text)
      .join(separator);
    return fitToWidth(joined, safeWidth);
  }

  return fitToWidth(active.map((segment) => segment.text).join(separator), safeWidth);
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

  while (active.length > 1 && visibleWidth(join()) > width) {
    let removableIndex = 0;
    for (let index = 1; index < active.length; index += 1) {
      const candidate = active[index];
      const current = active[removableIndex];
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

export function formatHomePath(path: string, home = process.env.HOME): string {
  if (!home) return path;

  const normalizedHome = home.replace(/[\\/]+$/u, "");
  if (path === normalizedHome) return "~";
  if (
    path.startsWith(`${normalizedHome}/`)
    || path.startsWith(`${normalizedHome}\\`)
  ) {
    return `~${path.slice(normalizedHome.length)}`;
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

/** Keep the trailing graphemes of `text` that fit within `width` display columns without splitting clusters. */
export function keepEnd(text: string, width: number): string {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0) return "";
  const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(text), part => part.segment);
  const kept: string[] = [];
  let used = 0;
  for (let index = graphemes.length - 1; index >= 0; index--) {
    const segment = graphemes[index]!;
    const segmentWidth = visibleWidth(segment);
    if (used + segmentWidth > safeWidth) break;
    kept.push(segment);
    used += segmentWidth;
  }
  return kept.reverse().join("");
}

/** Shorten a slash-delimited path in the middle while preserving leading and trailing segments within `width`. */
export function middleEllipsis(path: string, width: number): string {
  const safeWidth = normalizeWidth(width);
  if (visibleWidth(path) <= safeWidth) return path;
  if (safeWidth <= 1) return safeWidth === 1 ? "…" : "";
  if (safeWidth < 8) return `…${keepEnd(path, safeWidth - 1)}`;
  const parts = path.split("/");
  let tail = parts.pop() ?? "";
  const head = parts.shift() ?? "";
  while (parts.length && visibleWidth(`${head}/…/${parts.at(-1)}/${tail}`) <= safeWidth) {
    tail = `${parts.pop()}/${tail}`;
  }
  const joined = head ? `${head}/…/${tail}` : `…/${tail}`;
  return visibleWidth(joined) <= safeWidth ? joined : `…${keepEnd(tail, safeWidth - 1)}`;
}
