import {
  asVisualRowCount,
  countWrappedSingleLineFast,
  fastVisibleWidth,
  fitToWidth,
  normalizeWidth,
  wrapSingleLineFast,
  type VisualRowCount,
} from "./layout.js";
import { cleanTerminalText } from "./explore-output.js";

const OVERLAY_BG_RESET_RE = /\x1b\[(?:0?|49)m/gu;
const BACKGROUND_RESET = "\x1b[49m";
const PAD_OPTIONS = { pad: true } as const;

export const DEFAULT_COLLAPSED_SCAN_CHARS = 8192;

export function isNoColor(): boolean {
  const value = process.env.NO_COLOR;
  return value !== undefined && value.length > 0;
}

export interface VisualPreviewResult {
  readonly lines: readonly string[];
  readonly hiddenRows: VisualRowCount;
  readonly scanLimited: boolean;
}

/**
 * Render a bounded visual-line preview for collapsed tool output.
 * Stops scanning after `maxScanChars` so single-line multi-megabyte payloads
 * never perform full-string wrapping just to count hidden lines.
 */
export function previewVisualLines(
  text: string,
  width: number,
  maxVisualLines: number,
  maxScanChars = DEFAULT_COLLAPSED_SCAN_CHARS,
): VisualPreviewResult {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0 || maxVisualLines <= 0 || !text) {
    return { lines: [], hiddenRows: asVisualRowCount(0), scanLimited: false };
  }
  const scanLimited = text.length > maxScanChars;
  const bounded = scanLimited ? text.slice(0, maxScanChars) : text;
  // `cleanTerminalText` already removes `\r` (U+000D), leaving `\n` line separators.
  const normalized = cleanTerminalText(bounded);

  const shown: string[] = [];
  let hidden = 0;
  let start = 0;
  const len = normalized.length;

  while (start <= len) {
    let end = normalized.indexOf("\n", start);
    if (end === -1) end = len;
    const line = normalized.slice(start, end);
    start = end + 1;

    if (shown.length < maxVisualLines) {
      const wrapped = wrapSingleLineFast(line, safeWidth);
      if (wrapped.length === 0) {
        shown.push("");
      } else {
        for (let j = 0; j < wrapped.length; j++) {
          if (shown.length < maxVisualLines) {
            shown.push(wrapped[j]!);
          } else {
            hidden++;
          }
        }
      }
    } else if (line.length === 0) {
      hidden++;
    } else {
      const fastW = fastVisibleWidth(line);
      if (fastW >= 0 && fastW <= safeWidth) {
        hidden++;
      } else {
        hidden += countWrappedSingleLineFast(line, safeWidth);
      }
    }
  }

  return {
    lines: shown,
    hiddenRows: asVisualRowCount(hidden),
    scanLimited,
  };
}

/**
 * Paint a surface background across a full overlay line, restoring `bgAnsi`
 * after BOTH full SGR resets (`ESC[0m`/`ESC[m`) and background resets (`ESC[49m`)
 * emitted by nested diff lines while preserving inner diff backgrounds.
 */
export function paintOverlayBackground(
  line: string,
  width: number,
  bgAnsi: string,
): string {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0) return "";
  const fitted = fitToWidth(line, safeWidth, PAD_OPTIONS);
  if (!bgAnsi || isNoColor()) return fitted;
  if (!fitted.includes("\x1b[0m") && !fitted.includes("\x1b[m") && !fitted.includes("\x1b[49m")) {
    return `${bgAnsi}${fitted}${BACKGROUND_RESET}`;
  }
  const restored = fitted.replace(OVERLAY_BG_RESET_RE, (reset) => `${reset}${bgAnsi}`);
  return `${bgAnsi}${restored}${BACKGROUND_RESET}`;
}
