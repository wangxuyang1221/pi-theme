import { visibleWidth } from "@earendil-works/pi-tui";
import type { AgPainter } from "./palette.js";

export interface HintPair {
  readonly key: string;
  readonly label: string;
}

/** Antigravity CLI signature keybinding hint: bold accent key + muted capitalized label. */
export function renderKeyHint(paint: AgPainter, key: string, label: string): string {
  if (!key) return "";
  return `${paint.bold(paint.fg("accent", key))} ${paint.fg("muted", label)}`;
}

/** Join hints with ` · `, dropping items from right to left until they fit `maxWidth`. */
export function joinFittingHints(
  paint: AgPainter,
  items: readonly HintPair[],
  maxWidth: number,
): string {
  const valid = items.filter((item) => item.key.length > 0);
  if (valid.length === 0 || maxWidth <= 0) return "";
  const sep = paint.fg("dim", " · ");
  const rendered = valid.map((item) => renderKeyHint(paint, item.key, item.label));

  for (let count = rendered.length; count >= 1; count--) {
    const candidate = rendered.slice(0, count).join(sep);
    if (visibleWidth(candidate) <= maxWidth) return candidate;
  }
  return "";
}
