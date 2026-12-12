import assert from "node:assert/strict";
import { test } from "vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  initTheme,
  loadThemeFromPath,
  setThemeInstance,
  theme as globalThemeProxy,
} from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { cleanInlineText, cleanTerminalText, type TerminalStream } from "../../shared/ui/explore-output.js";
import {
  fastVisibleWidth,
  fitToWidth,
  measureVisibleWidth,
  paintFittedBackground,
  wrapTextWithAnsiFast,
} from "../../shared/ui/layout.js";
import { getThemeMemoToken } from "../../shared/ui/syntax-palette.js";
import { getToolThemeFingerprint } from "../../shared/ui/theme-fingerprint.js";
import { withEnv } from "../env.js";

test("fitToWidth matches host truncateToWidth byte-for-byte across ASCII, UI glyphs, SGR, APC, OSC-8, CJK, emoji, and combining marks", () => {
  const samples = [
    "",
    "hello world",
    "a".repeat(40),
    "≈123 t/s · 2–5 lines ✕ ⋯ ↯ ←↑→↓ ↵ π ✢✳✶✻✽ ⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏ ⎇⏵▰▱▴▹✦✧",
    "box ┌───┐ │█▓▒░│ └───┘",
    "\x1b[38;2;255;128;0mhello\x1b[39m \x1b[1;4mworld\x1b[0m!",
    "\x1b[31mabc\x1b[39mdefghij",
    "abc\x1b[31md\x1b[39mefgh",
    "\x1b[31m\x1b[1m",
    "prefix \x1b_pi:c\x07cursor \x1b_pi:fc\x07block\x1b_pi:/fc\x07 tail",
    "link \x1b]8;;https://example.com\x07click here\x1b]8;;\x07 after",
    "combining cafe\u0301 and abcde\u0301xyz",
    "tab\tseparated\tcolumns",
    "中文宽字符 mixed with ASCII 🚀🔥",
    "\x1b[38;2;120;200;140m中文测试\x1b[39m「全角，标点！」abc",
    "中文\x1b_pi:c\x07继续输入",
    "trailing spaces   ",
  ];
  const ellipses = ["", "…", "...", ">>"];
  const widths = [0, 1, 2, 3, 4, 5, 8, 12, 20, 40];

  for (const text of samples) {
    assert.equal(measureVisibleWidth(text), visibleWidth(text));
    for (const width of widths) {
      for (const ellipsis of ellipses) {
        for (const pad of [false, true]) {
          const actual = fitToWidth(text, width, { ellipsis, pad });
          const expected = width === 0 ? "" : truncateToWidth(text, width, ellipsis, pad);
          assert.equal(
            actual,
            expected,
            `mismatch for width=${width} ellipsis=${JSON.stringify(ellipsis)} pad=${pad} text=${JSON.stringify(text)}`,
          );
        }
      }
    }
  }
});

test("fastVisibleWidth matches host visibleWidth whenever non-negative", () => {
  const samples = [
    "",
    "plain ascii 0123456789",
    "≈42.5 t/s · 10–20 — ✕ ⋯ ↯ ←↑→↓ ↵ π ✢✳✶✻✽ ⠋⠙⠹⠸",
    "\x1b[38;5;214mstyled\x1b[39m \x1b[48;2;10;20;30mbg\x1b[49m",
    "cursor \x1b_pi:c\x07here",
    "box ┌──┐█▓▒░",
    "cjk 中文",
    "emoji 🚀",
    "tab\there",
    "osc8 \x1b]8;;https://x\x07ok\x1b]8;;\x07",
  ];

  for (const sample of samples) {
    const fast = fastVisibleWidth(sample);
    if (fast >= 0) {
      assert.equal(fast, visibleWidth(sample), `fastVisibleWidth mismatch for ${JSON.stringify(sample)}`);
    }
  }
  assert.ok(fastVisibleWidth("≈42 t/s · 2–5 ✕ ⋯ ↯ ⠋⠙ ✢✳") > 0);
});

test("wrapTextWithAnsiFast matches host wrapTextWithAnsi byte-for-byte", () => {
  const samples = [
    "",
    "short",
    "   ",
    "     ",
    "     abc",
    "     abcdef",
    "hello world foo bar baz",
    "supercalifragilisticexpialidocious",
    "a  b   c    d",
    "trailing spaces     ",
    "ui glyphs ≈12 t/s 2–5 — ✕ ⋯ ↯ ←↑→↓ ✢✳✶✻✽ ⠋⠙⠹⠸",
    "middle·dot·cjk·break·behavior·test",
    "\x1b[31mhello world foo bar\x1b[39m",
    "\x1b[1;4;38;2;10;20;30munderlined longwordthatexceedswidth\x1b[0m tail",
    "\x1b[9mstrike through text wrapping across lines\x1b[29m plain",
    "\x1b[31mred\x1b[22;39m \x1b[32mgreen\x1b[39m \x1b[34mblue\x1b[39m",
    "\x1b[38;5;240m   \x1b[0mnext",
    "\x1b[38;5;240m     \x1b[0m",
    "\x1b[31mword1\x1b[0m   \x1b[32mword2\x1b[0m",
    "\x1b[31mfirst line\nsecond line\r\nthird line\rfourth\x1b[0m",
    "plain\nmultiline\r\nwith\rvarious breaks and long wrapping text here",
    "\x1b[4;9;38;2;1;2;3;48;5;17mcombo\x1b[m reset",
    "mixed\ttab and 中文 wrapping with 🚀 emoji",
    "hyperlink \x1b]8;;https://example.com\x07long clickable link text\x1b]8;;\x07 end",
    "only-ansi\x1b[31m",
    "\x1b[31m",
  ];
  const widths = [1, 2, 3, 4, 5, 7, 10, 16, 40];

  for (const sample of samples) {
    for (const width of widths) {
      const expected = wrapTextWithAnsi(sample, width);
      assert.deepEqual(
        wrapTextWithAnsiFast(sample, width),
        expected,
        `wrapTextWithAnsiFast mismatch width=${width} text=${JSON.stringify(sample)}`,
      );
    }
  }
});

test("terminal cleaning matches Pi across replacements, rolling windows and arbitrary chunk boundaries", () => {
  const referenceClean = (text: string) =>
    stripTerminalSequences(text)
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ud800-\udfff\u202a-\u202e\u2066-\u2069\ufff9-\ufffb]/gu, "")
      .replace(/\t/gu, "  ");

  const samples = [
    "",
    "plain ascii\nline 2",
    "\x1b[31mred\x1b[0m\tindented\r\nnext",
    "emoji 😀🚀 and CJK 中文",
    "lone high \uD83D and lone low \uDE00 and pair \uD83D\uDE00",
    "split pair across ansi \uD83D\x1b[31m\uDE00 end",
    "bidi \u202eabc\u2066def\ufff9ghi\x00\x07\x7f\x9f",
    "osc \x1b]0;title\x07 and st \x1b]8;;https://a\x1b\\link\x1b]8;;\x1b\\ and apc \x1b_pi:c\x07",
    "bare esc \x1bX and incomplete \x1b[31",
  ];

  for (const sample of samples) {
    assert.equal(cleanTerminalText(sample), referenceClean(sample));
    assert.equal(cleanInlineText(sample), referenceClean(sample).replace(/[\r\n]+/gu, " ").trim());
  }

  // Incremental cleaning across arbitrary chunk splits, including mid-escape splits.
  const stream = "\x1b[32mline 1\x1b[0m\n\tline 2\r\n\x1b[31mred\x1b[39m 😀\npartial \x1b[34mblue\x1b[0m";
  const cache: TerminalStream = {};
  const replacements = [
    "head\n\x1b]title\n",
    "head\n\x1b]title\nsecret\x07output",
    "head\n\x1b[?25lone\ntwo\n",
    "head\n\x1b[?25lone\ntwo\nmore text",
    "else\n\ud83d\x1b[32m\ude00",
    "else\nnew\nsuffix",
    "new\nsuffix\n",
  ];
  for (const update of [...Array.from(stream, (_, i) => stream.slice(0, i + 1)), ...replacements]) {
    assert.equal(cleanTerminalText(update, cache), referenceClean(update), JSON.stringify(update));
  }
});

test("theme fingerprinting memoizes unmodified Theme instances, produces compact keys, and probes mutable proxies live", () => {
  const realTheme = loadThemeFromPath("extensions/codex-ui/themes/codex-pi.json", "truecolor");
  assert.ok(getThemeMemoToken(realTheme));

  const fp1 = getToolThemeFingerprint(realTheme, { syntax: true });
  const fp2 = getToolThemeFingerprint(realTheme, { syntax: true });
  assert.equal(fp1, fp2);
  assert.ok(fp1.length < 64, `expected compact fingerprint, got len=${fp1.length}: ${fp1}`);

  // Live NO_COLOR toggle must invalidate immediately.
  const fpNoColor = withEnv({ NO_COLOR: "1" }, () => getToolThemeFingerprint(realTheme, { syntax: true }));
  assert.notEqual(fpNoColor, fp1);

  // Proxy wrapping a real Theme MUST NOT be memoized.
  let color = 196;
  const proxyTheme = new Proxy(realTheme, {
    get(target, prop, receiver) {
      if (prop === "fg") {
        return (token: string, text: string) =>
          token === "syntaxKeyword" ? `\x1b[38;5;${color}m${text}\x1b[39m` : target.fg(token as never, text);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  assert.equal(getThemeMemoToken(proxyTheme), undefined);
  const p1 = getToolThemeFingerprint(proxyTheme, { syntax: true });
  color = 82;
  const p2 = getToolThemeFingerprint(proxyTheme, { syntax: true });
  assert.notEqual(p1, p2);

  // Monkey-patched real Theme instance MUST NOT be memoized.
  const patched = loadThemeFromPath("extensions/codex-ui/themes/codex-pi.json", "truecolor");
  const origFg = patched.fg.bind(patched);
  let override = 1;
  (patched as unknown as { fg: Theme["fg"] }).fg = (token, text) =>
    token === "text" ? `\x1b[38;5;${override}m${text}\x1b[39m` : origFg(token, text);
  assert.equal(getThemeMemoToken(patched), undefined);
  const m1 = getToolThemeFingerprint(patched);
  override = 2;
  const m2 = getToolThemeFingerprint(patched);
  assert.notEqual(m1, m2);
});

test("background paint restores modifiers across both forms of SGR reset", () => {
  const bg = "\x1b[48;2;20;24;32m";
  assert.equal(
    paintFittedBackground("a\x1b[0mb\x1b[mc", bg, "\x1b[2m"),
    `${bg}a\x1b[0m${bg}\x1b[2mb\x1b[m${bg}\x1b[2mc\x1b[49m`,
  );
});

test("Pi's global proxy follows the active palette", () => {
  initTheme("dark", false);
  const darkTheme = loadThemeFromPath("extensions/codex-ui/themes/codex-pi.json", "truecolor");
  const lightTheme = loadThemeFromPath("extensions/claude-code-ui/themes/claude-code.json", "truecolor");
  setThemeInstance(darkTheme);
  const tokDark = getThemeMemoToken(globalThemeProxy);
  const fpDark = getToolThemeFingerprint(globalThemeProxy, { syntax: true });
  assert.ok(tokDark !== undefined);
  assert.equal(tokDark, getThemeMemoToken(darkTheme));
  setThemeInstance(lightTheme);
  const tokLight = getThemeMemoToken(globalThemeProxy);
  const fpLight = getToolThemeFingerprint(globalThemeProxy, { syntax: true });
  assert.ok(tokLight !== undefined);
  assert.notEqual(tokLight, tokDark);
  assert.notEqual(fpLight, fpDark);
  initTheme("dark", false);
});
