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

const TRUECOLOR_LINES: readonly string[] = [
  "      \x1b[38;2;219;177;49m▄\x1b[39m\x1b[38;2;230;162;47m▀\x1b[39m\x1b[38;2;242;146;46m▀\x1b[39m\x1b[38;2;240;88;59m▄\x1b[39m    ",
  "     \x1b[38;2;158;195;69m▀\x1b[39m\x1b[38;2;196;184;58m▀\x1b[39m\x1b[38;2;219;177;49m▀\x1b[39m\x1b[38;2;242;146;46m▀\x1b[39m\x1b[38;2;241;117;58m▀\x1b[39m\x1b[38;2;240;88;59m▀\x1b[39m   ",
  "    \x1b[38;2;124;194;81m▀\x1b[39m\x1b[38;2;158;195;69m▀\x1b[39m\x1b[38;2;196;184;58m▀\x1b[39m\x1b[38;2;219;177;49m▀\x1b[39m\x1b[38;2;242;146;46m▀\x1b[39m\x1b[38;2;240;88;59m▀\x1b[39m\x1b[38;2;196;91;114m▀\x1b[39m\x1b[38;2;153;93;168m▀\x1b[39m  ",
  "   \x1b[38;2;109;198;148m▄\x1b[39m\x1b[38;2;124;194;81m▀\x1b[39m\x1b[38;2;158;195;69m▀\x1b[39m    \x1b[38;2;153;93;168m▀\x1b[39m\x1b[38;2;131;115;176m▀\x1b[39m\x1b[38;2;93;124;214m▄\x1b[39m ",
  "  \x1b[38;2;103;185;244m▄\x1b[39m\x1b[38;2;106;192;196m▀\x1b[39m\x1b[38;2;109;198;148m▀\x1b[39m      \x1b[38;2;93;124;214m▀\x1b[39m\x1b[38;2;56;134;251m▀\x1b[39m\x1b[38;2;66;133;244m▄\x1b[39m",
];

let cached256: readonly string[] | undefined;

export function renderEmblemLines(mode: ColorMode, noColor: boolean): readonly string[] {
  if (noColor) return RAW_LINES;
  if (mode === "truecolor") return TRUECOLOR_LINES;
  if (cached256) return cached256;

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

  cached256 = painted;
  return painted;
}
