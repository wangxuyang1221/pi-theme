import { AG_PRISM, type ColorMode, type PrismColorKey, rgbFg } from "./palette.js";

/** Observed 5-line half-block apex A emblem from `agy 1.5.28` (12 visible columns + 2-col base inset = 14 cols). */
export const EMBLEM_WIDTH = 14;

const RAW_LINES = [
  "      ▄▀▀▄    ",
  "     ▀▀▀▀▀▀   ",
  "    ▀▀▀▀▀▀▀▀  ",
  "   ▄▀▀    ▀▀▄ ",
  "  ▄▀▀      ▀▀▄",
] as const;

type ColorMap = Readonly<Record<number, PrismColorKey>>;

const ROW_COLORS: readonly ColorMap[] = [
  { 6: "gold", 7: "amberOrange", 8: "tangerine", 9: "coral" },
  { 5: "leaf", 6: "goldLeaf", 7: "gold", 8: "tangerine", 9: "orangeCoral", 10: "coral" },
  { 4: "green", 5: "leaf", 6: "goldLeaf", 7: "gold", 8: "tangerine", 9: "coral", 10: "coralViolet", 11: "violet" },
  { 3: "mint", 4: "green", 5: "leaf", 10: "violet", 11: "indigo", 12: "blueViolet" },
  { 2: "sky", 3: "mintSky", 4: "mint", 11: "blueViolet", 12: "electricBlue", 13: "googleBlue" },
];

const cachedByMode = new Map<string, readonly string[]>();

export function renderEmblemLines(mode: ColorMode, noColor: boolean): readonly string[] {
  const key = noColor ? "nocolor" : mode;
  const hit = cachedByMode.get(key);
  if (hit) return hit;

  if (noColor) {
    cachedByMode.set(key, RAW_LINES);
    return RAW_LINES;
  }

  const painted = RAW_LINES.map((line, rowIndex) => {
    const colorRow = ROW_COLORS[rowIndex]!;
    let out = "";
    let runColor: PrismColorKey | undefined;
    let runText = "";

    const flush = (): void => {
      if (!runText) return;
      out += runColor ? rgbFg(AG_PRISM[runColor], runText, mode, false) : runText;
      runText = "";
    };

    for (let col = 0; col < line.length; col++) {
      const ch = line[col]!;
      const colKey = ch === " " ? undefined : colorRow[col];
      if (colKey !== runColor) {
        flush();
        runColor = colKey;
      }
      runText += ch;
    }
    flush();
    return out;
  });

  cachedByMode.set(key, painted);
  return painted;
}
