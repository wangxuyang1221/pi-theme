import assert from "node:assert/strict";
import { test } from "vitest";
import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import {
  initTheme,
  loadThemeFromPath,
  setThemeInstance,
  theme as globalThemeProxy,
} from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import {
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  cleanInlineText,
  cleanTerminalText,
  cleanTerminalTextIncremental,
} from "../../shared/ui/explore-output.js";
import { sanitizeDiffSource } from "../../shared/ui/diff-source.js";
import { sanitizeStatus } from "../../shared/ui/footer-status.js";
import { JsonUnits } from "../../shared/ui/json-units.js";
import {
  formatKeyBindings,
  resolveKeyHint,
  resolveKeyText,
} from "../../shared/ui/keybinding-hints.js";
import {
  countWrappedSingleLineFast,
  fastVisibleWidth,
  fitSegments,
  fitToWidth,
  formatHomePath,
  keepEnd,
  measureVisibleWidth,
  middleEllipsis,
  paintFittedBackground,
  paintForeground,
  stripTerminalSequencesFast,
  wrapSingleLineFast,
  wrapTextWithAnsiFast,
} from "../../shared/ui/layout.js";
import {
  prefixMarkdown,
  startsWithMarkdownBlock,
  stripLeadingBlankLines,
} from "../../shared/ui/markdown-prefix.js";
import { draftLinesStartWithBang } from "../../shared/ui/profile-editor.js";
import { ToolRenderCache } from "../../shared/ui/render-cache.js";
import { ResponsiveLinesComponent } from "../../shared/ui/responsive-lines.js";
import { redactDisplayText, redactValueBounded, sanitizeDisplayText } from "../../shared/ui/sanitize.js";
import {
  getSpeedBadgeVariants,
  selectFittingSpeedVariant,
} from "../../shared/ui/service-tier.js";
import {
  canMemoizeTheme,
  clearHighlightCaches,
  createLineHighlighter,
  getEditSyntaxFingerprint,
  getThemeMemoToken,
  highlightCodeBlockCached,
  highlightLineCached,
  matchesThemeMemoToken,
} from "../../shared/ui/syntax-palette.js";
import { parseDisplayDiff, parseUnifiedPatch } from "../../shared/ui/native-tools.js";
import { getToolThemeFingerprint } from "../../shared/ui/theme-fingerprint.js";
import {
  estimateTextMilliTokens,
  ScalarTokenCounter,
  scalarMilliTokens,
} from "../../shared/ui/token-estimator.js";
import { TokenRate } from "../../shared/ui/token-rate.js";
import { previewVisualLines } from "../../shared/ui/tool-preview-lines.js";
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
    "trailing spaces   ",
  ];
  const ellipses = ["", "…", "...", ">>"];
  const widths = [0, 1, 2, 3, 4, 5, 8, 12, 20, 40];

  for (const text of samples) {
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

test("wrapSingleLineFast, wrapTextWithAnsiFast, and countWrappedSingleLineFast match host wrapTextWithAnsi byte-for-byte", () => {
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
      if (!sample.includes("\n") && !sample.includes("\r")) {
        assert.deepEqual(
          wrapSingleLineFast(sample, width),
          expected,
          `wrapSingleLineFast mismatch width=${width} text=${JSON.stringify(sample)}`,
        );
        assert.equal(
          countWrappedSingleLineFast(sample, width),
          expected.length,
          `countWrappedSingleLineFast mismatch width=${width} text=${JSON.stringify(sample)}`,
        );
      }
    }
  }
});

test("cleanTerminalText, cleanTerminalTextIncremental, and stripTerminalSequencesFast match reference behavior", () => {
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
    assert.equal(stripTerminalSequencesFast(sample), stripTerminalSequences(sample));
    assert.equal(cleanTerminalText(sample), referenceClean(sample));
    assert.equal(cleanInlineText(sample), referenceClean(sample).replace(/[\r\n]+/gu, " ").trim());
  }

  // Incremental cleaning across arbitrary chunk splits, including mid-escape splits.
  const stream = "\x1b[32mline 1\x1b[0m\n\tline 2\r\n\x1b[31mred\x1b[39m 😀\npartial \x1b[34mblue\x1b[0m";
  let cache = undefined;
  let built = "";
  for (let i = 0; i < stream.length; i += 3) {
    built += stream.slice(i, i + 3);
    const res = cleanTerminalTextIncremental(built, cache);
    cache = res.cache;
    assert.equal(res.cleaned, referenceClean(built), `incremental mismatch at len=${built.length}`);
  }
});

test("prefixMarkdown and startsWithMarkdownBlock preserve CommonMark edge cases", () => {
  const cases: Array<[string, boolean]> = [
    ["plain paragraph", false],
    ["plain paragraph\nsecond line", false],
    ["# heading", true],
    ["#\nnot a heading", false],
    ["#\talso heading", true],
    ["Heading\n===", true],
    ["   \n===", true],
    ["col1 | col2\n--- | ---", true],
    ["[ref]: https://example.com", true],
    ["   [ref]: https://example.com", true],
    ["    [ref]: https://example.com", true],
    ["\tcode", true],
    [" \tcode", true],
    ["---", true],
    ["  * * *", true],
    ["- item", true],
    ["1. item", true],
    ["> quote", true],
    ["```ts\ncode\n```", true],
  ];

  for (const [input, expected] of cases) {
    assert.equal(startsWithMarkdownBlock(input), expected, `startsWithMarkdownBlock(${JSON.stringify(input)})`);
  }

  assert.equal(stripLeadingBlankLines("plain"), "plain");
  assert.equal(stripLeadingBlankLines("  \n\t\r\n  indented"), "  indented");
  assert.equal(stripLeadingBlankLines("   \rnot-crlf"), "   \rnot-crlf");
  assert.equal(prefixMarkdown("   \n\t  ", { prefix: "› ", blockMode: "separate-line" }), "   \n\t  ");
  assert.equal(prefixMarkdown("hello world", { prefix: "› ", blockMode: "separate-line" }), "› hello world");
  assert.equal(prefixMarkdown("# title", { prefix: "› ", blockMode: "separate-line" }), "›\n\n# title");
  assert.equal(prefixMarkdown("# title", { prefix: "› ", blockMode: "omit-prefix" }), "# title");
});

test("theme fingerprinting memoizes unmodified Theme instances, produces compact keys, and probes mutable proxies live", () => {
  const realTheme = loadThemeFromPath("extensions/codex-ui/themes/codex-pi.json", "truecolor");
  assert.equal(canMemoizeTheme(realTheme), true);

  const fp1 = getToolThemeFingerprint(realTheme, { syntax: true });
  const fp2 = getToolThemeFingerprint(realTheme, { syntax: true });
  assert.equal(fp1, fp2);
  assert.ok(fp1.length < 64, `expected compact fingerprint, got len=${fp1.length}: ${fp1}`);

  const syntaxFp = getEditSyntaxFingerprint(realTheme);
  assert.ok(syntaxFp.length < 24, `expected compact syntax fingerprint, got ${syntaxFp}`);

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
  assert.equal(canMemoizeTheme(proxyTheme), false);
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
  assert.equal(canMemoizeTheme(patched), false);
  const m1 = getToolThemeFingerprint(patched);
  override = 2;
  const m2 = getToolThemeFingerprint(patched);
  assert.notEqual(m1, m2);
});

test("aux primitives keep exact semantics across fast paths", () => {
  // middleEllipsis, keepEnd, formatHomePath, fitSegments, paintFittedBackground, paintForeground
  assert.equal(middleEllipsis("a/b/c/d/file.ts", 12), "a/…/file.ts");
  assert.equal(middleEllipsis("packages/core/src/utils/deep/index.ts", 28), "packages/…/deep/index.ts");
  assert.equal(keepEnd("abcdef", 3), "def");
  assert.equal(keepEnd("a中文b", 3), "文b");
  assert.equal(formatHomePath("/Users/demo/project/file.ts", "/Users/demo/"), "~/project/file.ts");
  assert.equal(formatHomePath("/Users/demo", "/Users/demo///"), "~");
  assert.equal(formatHomePath("/foo", "/"), "~/foo");
  assert.equal(
    fitSegments([{ text: "left", priority: 2 }, { text: "right", priority: 1 }], 20, " · "),
    "left · right",
  );
  assert.equal(paintFittedBackground("plain", "\x1b[48;5;236m"), "\x1b[48;5;236mplain\x1b[49m");
  assert.equal(
    paintFittedBackground("a\x1b[0mb", "\x1b[48;5;236m", "\x1b[2m"),
    "\x1b[48;5;236ma\x1b[0m\x1b[48;5;236m\x1b[2mb\x1b[49m",
  );
  assert.equal(paintForeground("plain", "\x1b[38;5;250m"), "\x1b[38;5;250mplain\x1b[39m");

  // sanitizeDiffSource, sanitizeStatus, redactDisplayText
  assert.equal(sanitizeDiffSource("const x = 1;"), "const x = 1;");
  assert.equal(sanitizeDiffSource("a\x1b[31mb\x07c"), "abc");
  assert.equal(sanitizeStatus("ready"), "ready");
  assert.equal(sanitizeStatus("· \x1b[31mfoo\t\nbar\x1b[0m "), "foo bar");
  assert.equal(redactDisplayText("Error: token=supersecret123"), "Error: token=[redacted]");
  assert.equal(redactDisplayText("max_tokens=100 page_token=abc"), "max_tokens=100 page_token=abc");

  // previewVisualLines
  const preview = previewVisualLines("line1\nline2\nline3\nline4\nline5", 20, 2);
  assert.deepEqual(preview.lines, ["line1", "line2"]);
  assert.equal(preview.hiddenRows, 3);

  // ResponsiveLinesComponent.setRendererIfChanged
  const comp = new ResponsiveLinesComponent();
  let calls = 0;
  assert.equal(comp.setRendererIfChanged("k1", () => { calls++; return ["a"]; }, { linesAlreadyFit: true }), true);
  assert.deepEqual(comp.render(10), ["a"]);
  assert.equal(comp.setRendererIfChanged("k1", () => { calls++; return ["a"]; }, { linesAlreadyFit: true }), false);
  assert.deepEqual(comp.render(10), ["a"]);
  assert.equal(calls, 1);
  assert.equal(comp.setRendererIfChanged("k2", () => { calls++; return ["b"]; }, { linesAlreadyFit: true }), true);
  assert.deepEqual(comp.render(10), ["b"]);
  assert.equal(calls, 2);

  // ToolRenderCache.linesForRevision hit fast path + eviction
  const cache = new ToolRenderCache();
  const scope = cache.scope();
  let computed = 0;
  const r1 = scope.linesForRevision!("slot", 1, "k1", () => { computed++; return ["v1"]; });
  const r2 = scope.linesForRevision!("slot", 1, "k1", () => { computed++; return ["v1-again"]; });
  assert.deepEqual(r1, ["v1"]);
  assert.equal(r2, r1);
  assert.equal(computed, 1);
  const r3 = scope.linesForRevision!("slot", 2, "k2", () => { computed++; return ["v2"]; });
  assert.deepEqual(r3, ["v2"]);
  assert.equal(computed, 2);

  // ScalarTokenCounter & JsonUnits chunk-invariance
  const text = "Hello 123!\n中文😀\uD83D";
  const single = estimateTextMilliTokens(text);
  const counter = new ScalarTokenCounter();
  let split = 0;
  for (let i = 0; i < text.length; i++) split += counter.push(text.slice(i, i + 1));
  split += counter.flush();
  assert.equal(split, single);
  assert.equal(scalarMilliTokens(0x41), 240);

  const json = '{"msg": "hi \\n \\u0041 😀", "n": 42}';
  const j1 = new JsonUnits();
  const j2 = new JsonUnits();
  const wholeJson = j1.push(json) + j1.flush();
  let chunkedJson = 0;
  for (let i = 0; i < json.length; i += 2) chunkedJson += j2.push(json.slice(i, i + 2));
  chunkedJson += j2.flush();
  assert.equal(chunkedJson, wholeJson);

  // TokenRate fast-return throttle & silence expiry
  let now = 0;
  const rate = new TokenRate(() => now);
  const msg = {
    role: "assistant" as const,
    provider: "test",
    api: "test",
    model: "test",
    content: [{ type: "text" as const, text: "" }],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop" as const,
    timestamp: 0,
  };
  rate.start(msg);
  rate.update({ type: "text_delta", contentIndex: 0, delta: "hello world ", partial: msg });
  now = 500;
  rate.update({ type: "text_delta", contentIndex: 0, delta: "more streaming tokens", partial: msg });
  const lbl1 = rate.label();
  assert.match(lbl1, /t\/s$/u);
  now = 600;
  assert.equal(rate.label(), lbl1);
  now = 3000;
  assert.equal(rate.label(), "-- t/s");

  // Service tier frozen variants & cached widths
  const v1 = getSpeedBadgeVariants("ultrafast", "nf-md");
  const v2 = getSpeedBadgeVariants("ultrafast", "nf-md");
  assert.equal(v1, v2);
  assert.ok(Object.isFrozen(v1));
  assert.equal(selectFittingSpeedVariant(v1!, 100), "wide");
  assert.equal(selectFittingSpeedVariant(v1!, 0), undefined);

  // Keybinding hints fast paths
  assert.equal(formatKeyBindings(["ctrl+o"]), "ctrl+o");
  assert.equal(formatKeyBindings(["escape"], { shortEscape: true }), "esc");
  assert.equal(resolveKeyText({}, undefined, "app.tools.expand"), "ctrl+o");
  assert.equal(resolveKeyHint({}, undefined, "app.tools.expand", "to expand"), "ctrl+o to expand");
});

test("second-pass fast paths stay byte-exact for CJK fitToWidth, SGR row counting, fused cleanTerminalText, global theme proxy tokens, and redaction", () => {
  // CJK & fullwidth fast-path width + truncation parity (including odd straddling & combining marks)
  const cjkSamples = [
    "检查 $verify-pi-codex-ui 和 $fast-mode 在中英混合输入时的光标定位与颜色恢复。",
    "\x1b[38;2;120;200;140m中文测试\x1b[39m「全角，标点！」abc",
    "中\u0301文混合a\u0301bc",
    "中文\x1b_pi:c\x07继续输入",
  ];
  for (const sample of cjkSamples) {
    assert.equal(measureVisibleWidth(sample), visibleWidth(sample));
    for (const width of [1, 2, 3, 4, 5, 7, 12, 25, 80]) {
      for (const ellipsis of ["", "…", "..."]) {
        for (const pad of [false, true]) {
          assert.equal(
            fitToWidth(sample, width, { ellipsis, pad }),
            truncateToWidth(sample, width, ellipsis, pad),
            `CJK fitToWidth mismatch width=${width} ellipsis=${JSON.stringify(ellipsis)} pad=${pad} sample=${JSON.stringify(sample)}`,
          );
        }
      }
    }
  }

  // Zero-alloc SGR row counting parity (including trailing spaces with active SGR & long words)
  const sgrLines = [
    "\x1b[38;2;180;190;254mconst\x1b[39m value = computeLongIdentifierName(alpha, beta, gamma);",
    "\x1b[31m" + "a".repeat(25) + "   \x1b[39m",
    "\x1b[32mhello world     ",
    "\x1b[33m" + " ".repeat(15) + "word\x1b[39m",
    "\x1b[4m\x1b[38;5;208munderline-long-segment-without-spaces-1234567890\x1b[0m",
  ];
  for (const line of sgrLines) {
    for (const width of [1, 4, 8, 10, 12, 20, 40]) {
      assert.equal(
        countWrappedSingleLineFast(line, width),
        wrapTextWithAnsi(line, width).length,
        `countWrappedSingleLineFast mismatch width=${width} line=${JSON.stringify(line)}`,
      );
    }
  }

  // Fused cleanTerminalText parity including surrogate pair split across an ANSI sequence
  assert.equal(cleanTerminalText("\ud83d\x1b[31m\ude00"), "\ud83d\ude00");
  assert.equal(cleanTerminalText("\x1b[31mPASS\x1b[39m\t\x1b]8;;https://example.com\x07link\x1b]8;;\x07\x00\u202eok"), "PASS  linkok");
  assert.equal(cleanTerminalText("bare\x1besc"), "bareesc");

  // Zero-regex paintForeground & paintFittedBackground parity
  const fg = "\x1b[38;2;200;200;200m";
  const bg = "\x1b[48;2;20;24;32m";
  assert.equal(
    paintForeground("a\x1b[31mred\x1b[39mb\x1b[2m\x1b[22;39mc\x1b[0md\x1b[me", fg),
    `${fg}a\x1b[31mred\x1b[39m${fg}b\x1b[2m\x1b[22;39m${fg}c\x1b[0m${fg}d\x1b[m${fg}e\x1b[39m`,
  );
  assert.equal(
    paintFittedBackground("a\x1b[0mb\x1b[mc", bg, "\x1b[2m"),
    `${bg}a\x1b[0m${bg}\x1b[2mb\x1b[m${bg}\x1b[2mc\x1b[49m`,
  );

  // getThemeMemoToken tracks Pi global theme Proxy identity across setThemeInstance switches
  initTheme("dark", false);
  const darkTheme = loadThemeFromPath("extensions/codex-ui/themes/codex-pi.json", "truecolor");
  const lightTheme = loadThemeFromPath("extensions/claude-code-ui/themes/claude-code.json", "truecolor");
  setThemeInstance(darkTheme);
  const tokDark = getThemeMemoToken(globalThemeProxy);
  const fpDark = getToolThemeFingerprint(globalThemeProxy, { syntax: true });
  assert.ok(tokDark !== undefined);
  assert.equal(tokDark, getThemeMemoToken(darkTheme));
  assert.equal(canMemoizeTheme(globalThemeProxy), false);
  setThemeInstance(lightTheme);
  const tokLight = getThemeMemoToken(globalThemeProxy);
  const fpLight = getToolThemeFingerprint(globalThemeProxy, { syntax: true });
  assert.ok(tokLight !== undefined);
  assert.notEqual(tokLight, tokDark);
  assert.notEqual(fpLight, fpDark);
  initTheme("dark", false);

  // sanitizeDisplayText & redactValueBounded trustPlainData parity
  assert.equal(sanitizeDisplayText("plain-ascii-value-12345"), "plain-ascii-value-12345");
  assert.equal(sanitizeDisplayText("Bearer supersecret123456"), "Bearer [redacted]");
  const parsed = JSON.parse('{"ok":true,"token":"abc","nested":{"path":"src/index.ts","note":"Bearer secret12345678"}}');
  assert.deepEqual(
    redactValueBounded(parsed, 4096, { trustPlainData: true }),
    redactValueBounded(parsed, 4096),
  );

  // draftLinesStartWithBang ASCII + Unicode whitespace parity
  assert.equal(draftLinesStartWithBang(["", "   ", "  !ls"]), true);
  assert.equal(draftLinesStartWithBang(["\u3000!ls"]), true);
  assert.equal(draftLinesStartWithBang(["  hello !ls"]), false);
});

test("Wave 3 shared syntax highlight LRU, theme token fast check, and diff parser parity", () => {
  clearHighlightCaches();
  initTheme("dark", false);
  const darkTheme = loadThemeFromPath("extensions/codex-ui/themes/codex-pi.json", "truecolor");
  const lightTheme = loadThemeFromPath("extensions/claude-code-ui/themes/claude-code.json", "truecolor");

  try {
    setThemeInstance(darkTheme);
    const darkToken = getThemeMemoToken(globalThemeProxy);
    assert.ok(darkToken !== undefined);
    assert.equal(matchesThemeMemoToken(globalThemeProxy, globalThemeProxy, darkToken), true);

    const tsLine = "export const answer: number = 42;";
    const expectedDarkTs = highlightCode(tsLine, "typescript")[0] ?? tsLine;
    assert.equal(highlightLineCached(tsLine, "typescript", globalThemeProxy), expectedDarkTs);
    assert.equal(createLineHighlighter("typescript", globalThemeProxy)(tsLine), expectedDarkTs);

    const jsonLines = ["{", '  "ok": true,', '  "count": 7', "}"];
    const expectedDarkJson = highlightCode(jsonLines.join("\n"), "json");
    const cachedDarkJson1 = highlightCodeBlockCached(jsonLines, "json", globalThemeProxy);
    const cachedDarkJson2 = highlightCodeBlockCached(jsonLines, "json", globalThemeProxy);
    assert.deepEqual(cachedDarkJson1, expectedDarkJson);
    assert.equal(cachedDarkJson2, cachedDarkJson1, "identical array ref reuses highlighted block in O(1)");

    // Theme switch invalidates matchesThemeMemoToken and cached syntax highlights immediately.
    setThemeInstance(lightTheme);
    assert.equal(matchesThemeMemoToken(globalThemeProxy, globalThemeProxy, darkToken), false);
    const lightToken = getThemeMemoToken(globalThemeProxy);
    assert.ok(lightToken !== undefined && lightToken !== darkToken);
    assert.equal(matchesThemeMemoToken(globalThemeProxy, globalThemeProxy, lightToken), true);

    const expectedLightTs = highlightCode(tsLine, "typescript")[0] ?? tsLine;
    assert.equal(highlightLineCached(tsLine, "typescript", globalThemeProxy), expectedLightTs);
    const expectedLightJson = highlightCode(jsonLines.join("\n"), "json");
    assert.deepEqual(highlightCodeBlockCached(jsonLines, "json", globalThemeProxy), expectedLightJson);

    // Switching back to dark still matches exact dark output.
    setThemeInstance(darkTheme);
    assert.equal(highlightLineCached(tsLine, "typescript", globalThemeProxy), expectedDarkTs);
    assert.deepEqual(highlightCodeBlockCached(jsonLines, "json", globalThemeProxy), expectedDarkJson);

    // Monkey-patched theme fails matchesThemeMemoToken immediately.
    const patched = loadThemeFromPath("extensions/codex-ui/themes/codex-pi.json", "truecolor");
    const patchedTok = getThemeMemoToken(patched);
    assert.ok(patchedTok !== undefined);
    assert.equal(matchesThemeMemoToken(patched, patched, patchedTok), true);
    const origFg = patched.fg.bind(patched);
    (patched as unknown as { fg: Theme["fg"] }).fg = (token, text) => origFg(token, text);
    assert.equal(matchesThemeMemoToken(patched, patched, patchedTok), false);

    // parseDisplayDiff & parseUnifiedPatch edge cases
    assert.deepEqual(parseDisplayDiff(""), []);
    assert.deepEqual(parseDisplayDiff("+10 const x = 1;\n-11 const y = 2;\n    ...\n 12\u00a0tail\n"), [
      { kind: "added", lineNumber: 10, text: "const x = 1;" },
      { kind: "removed", lineNumber: 11, text: "const y = 2;" },
      { kind: "hunk", lineNumber: undefined, text: "⋮" },
      { kind: "context", lineNumber: 12, text: "tail" },
    ]);
    assert.deepEqual(
      parseUnifiedPatch("--- a.ts\n+++ a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n\\ No newline at end of file\n"),
      [
        { kind: "removed", lineNumber: 1, text: "old" },
        { kind: "added", lineNumber: 1, text: "new" },
      ],
    );
  } finally {
    initTheme("dark", false);
    clearHighlightCaches();
  }
});
