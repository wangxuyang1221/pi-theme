import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { asVisualRowCount, fitToWidth, normalizeWidth, type VisualRowCount } from "./layout.js";
import { cleanTerminalText } from "./explore-output.js";

const OVERLAY_BG_RESET_RE = /\x1b\[(?:0?|49)m/gu;
const BACKGROUND_RESET = "\x1b[49m";

export const DEFAULT_COLLAPSED_SCAN_CHARS = 8192;

export function isNoColor(): boolean {
  return Boolean(process.env.NO_COLOR && process.env.NO_COLOR.length > 0);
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
  const normalized = cleanTerminalText(bounded).replace(/\r\n/gu, "\n");
  const logical = normalized.split("\n");

  const visual: string[] = [];
  for (const line of logical) {
    const wrapped = wrapTextWithAnsi(line, safeWidth);
    if (wrapped.length === 0) {
      visual.push("");
    } else {
      for (const segment of wrapped) visual.push(segment);
    }
  }
  const shown = visual.slice(0, maxVisualLines);
  const hidden = Math.max(0, visual.length - shown.length);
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
  const fitted = fitToWidth(line, safeWidth, { pad: true });
  if (!bgAnsi || isNoColor()) return fitted;
  const restored = fitted.replace(OVERLAY_BG_RESET_RE, (reset) => `${reset}${bgAnsi}`);
  return `${bgAnsi}${restored}${BACKGROUND_RESET}`;
}
