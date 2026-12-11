import { measureVisibleWidth } from "../../../shared/ui/layout.js";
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
  if (items.length === 0 || maxWidth <= 0) return "";
  const rendered: string[] = [];
  let totalW = 0;
  let fitCount = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.key.length === 0) continue;
    const text = renderKeyHint(paint, item.key, item.label);
    const w = measureVisibleWidth(text);
    const nextTotal = rendered.length === 0 ? w : totalW + 3 + w;
    if (nextTotal > maxWidth) break;
    rendered.push(text);
    totalW = nextTotal;
    fitCount = rendered.length;
  }

  if (fitCount === 0) return "";
  if (fitCount === 1) return rendered[0]!;
  const sep = paint.fg("dim", " · ");
  let out = rendered[0]!;
  for (let i = 1; i < fitCount; i++) {
    out += `${sep}${rendered[i]!}`;
  }
  return out;
}
