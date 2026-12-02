import assert from "node:assert/strict";
import { test } from "vitest";
import { truncateToWidth } from "@earendil-works/pi-tui";

import { fitToWidth, type FitToWidthOptions } from "../../shared/ui/layout.js";

const WIDTHS = [0, 1, 2, 10, 80, 120] as const;
const OPTION_MATRIX: readonly FitToWidthOptions[] = [
  {},
  { pad: false, ellipsis: "" },
  { pad: true, ellipsis: "" },
  { pad: false, ellipsis: "…" },
  { pad: true, ellipsis: "…" },
];

const UI_GLYPHS = ["⎿", "•", "●", "›", "❯", "·", "…", "⋮", "✘", "∴", "◦"] as const;
const BOX_DRAWING = Array.from({ length: 0x80 }, (_, index) => String.fromCharCode(0x2500 + index));

const SGR_DIM = "\x1b[2m";
const SGR_FG = "\x1b[38;2;120;130;140m";
const SGR_RESET = "\x1b[0m";
const SGR_FG_RESET = "\x1b[39m";
const CURSOR_MARKER = "\x1b_pi:c\x07";
const FAKE_CURSOR_MARKER = "\x1b_pi:fc\x07";

function displayCase(text: string): string {
  return JSON.stringify(text);
}

function assertParity(text: string): void {
  for (const width of WIDTHS) {
    for (const options of OPTION_MATRIX) {
      const expected = truncateToWidth(text, width, options.ellipsis ?? "", options.pad ?? false);
      const actual = fitToWidth(text, width, options);
      assert.equal(
        actual,
        expected,
        `fitToWidth diverged from truncateToWidth for ${displayCase(text)} at width ${width} with ${JSON.stringify(options)}`,
      );
    }
  }
}

test("fitToWidth matches host truncation for every box-drawing code point", () => {
  for (const glyph of BOX_DRAWING) {
    assertParity(glyph);
    assertParity(`${glyph}${glyph}${glyph}`);
    assertParity(`${SGR_DIM}${glyph.repeat(12)}${SGR_RESET}`);
    assertParity(`ab ${glyph} cd`);
  }
  assertParity(BOX_DRAWING.join(""));
  assertParity(`${SGR_FG}${BOX_DRAWING.join("")}${SGR_FG_RESET}`);
});

test("fitToWidth matches host truncation for single-cell UI glyphs", () => {
  for (const glyph of UI_GLYPHS) {
    assertParity(glyph);
    assertParity(`${glyph} item`);
    assertParity(`${SGR_FG}${glyph}${SGR_FG_RESET} label`);
    assertParity(`  ${glyph}${"x".repeat(78)}`);
    assertParity(`  ${glyph}${"x".repeat(200)}`);
  }
  assertParity(UI_GLYPHS.join(""));
});

test("fitToWidth matches host truncation for styled box-drawing lines that fit or overflow", () => {
  const shortLine = `${SGR_DIM}└${SGR_RESET} ${SGR_FG}Read${SGR_FG_RESET} file.ts`;
  const ruleLine = `${SGR_DIM}${"─".repeat(79)}${SGR_RESET}`;
  const exactLine = `${SGR_DIM}${"─".repeat(80)}${SGR_RESET}`;
  const longLine = `${SGR_DIM}${"─".repeat(200)}${SGR_RESET}`;
  const treeLine = `  ${SGR_DIM}⎿${SGR_RESET}  ${SGR_FG}${"output ".repeat(30)}${SGR_FG_RESET}`;
  const mixedResets = `\x1b[1;38;5;208m●\x1b[22;39m ${SGR_FG}❯${SGR_RESET} prompt \x1b[K`;
  for (const line of [shortLine, ruleLine, exactLine, longLine, treeLine, mixedResets]) {
    assertParity(line);
  }
});

test("fitToWidth matches host truncation around zero-width APC cursor markers", () => {
  assertParity(CURSOR_MARKER);
  assertParity(FAKE_CURSOR_MARKER);
  assertParity(`❯ hello${CURSOR_MARKER} world`);
  assertParity(`${SGR_FG}│${SGR_RESET} ab${FAKE_CURSOR_MARKER}\x1b[7m \x1b[27m`);
  assertParity(`│ ${"x".repeat(9)}${CURSOR_MARKER}`);
  assertParity(`│ ${"x".repeat(200)}${CURSOR_MARKER}`);
  assertParity(`\x1b_pi:c\x1b\\ └ st-terminated`);
});

test("fitToWidth matches host truncation for inputs that need the slow path", () => {
  const samples = [
    "",
    "plain ascii",
    "x".repeat(200),
    "\x1b]8;;https://example.com\x07link\x1b]8;;\x07 └ tail",
    `\x1b]8;;https://example.com\x1b\\${"long link ".repeat(20)}\x1b]8;;\x1b\\`,
    "中文宽字符 └ 测试",
    "中".repeat(70),
    "emoji 🚀 ● ok",
    "👍🏽 skin tone ─",
    "cafe\u0301 ─ combined",
    "e\u0301",
    "─\u0301",
    "❯\ufe0f",
    "tab\tseparated └",
    `\t${"y".repeat(100)}`,
    "unclosed csi \x1b[38;2;1 └",
    "unclosed apc \x1b_pi:c └",
    "unclosed osc \x1b]8;;https://example.com └",
    "lonely escape \x1b └",
    "trailing escape └\x1b",
    "csi with other final \x1b[2A └ moved",
    "csi with late terminator \x1b[2A text \x1b[0m end",
    "private csi \x1b[?25l └",
    "del \x7f └",
    "newline \n └",
    "nbsp \u00a0 └",
    "lone surrogate \ud83d └",
  ];
  for (const sample of samples) {
    assertParity(sample);
  }
});
