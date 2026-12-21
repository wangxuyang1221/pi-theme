import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, test } from "vitest";
import type { ExtensionAPI, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, stripTerminalSequences, visibleWidth, type EditorTheme, type TUI } from "@earendil-works/pi-tui";

import { registerTools } from "../../../shared/ui/native-tools.js";
import { ToolRenderCache } from "../../../shared/ui/render-cache.js";
import { getSpeedIcon } from "../../../shared/ui/service-tier.js";
import { withEnv } from "../../../test-support/env.js";
import antigravityUiExtension, { ANTIGRAVITY_THEME_NAME } from "../src/index.js";
import {
  composeDivider,
  renderHorizonBottomDivider,
  thinkingLabelVariants,
  topLeftLabelVariants,
} from "../src/divider.js";
import { AntigravityEditor } from "../src/editor.js";
import { AntigravityFooter, renderAntigravityFooter } from "../src/footer.js";
import { AntigravityHeader } from "../src/header.js";
import { createAntigravityMarkdownTransformer, formatAntigravityMarkdown } from "../src/markdown.js";
import { agPaint } from "../src/palette.js";
import { renderAntigravityReadGroup } from "../src/read-layout.js";
import {
  formatAntigravitySentUserMention,
  renderAntigravityActiveSkillsBar,
  renderAntigravitySkillDropdown,
  renderAntigravityTranscriptCard,
  resolveAntigravityActiveTriggerPaint,
  resolveAntigravityMentionSpans,
} from "../src/skill-ui.js";
import { antigravityTools } from "../src/tools.js";
import { paintLineSpans } from "../../../shared/ui/skill-mentions.js";
import { antigravityToolPresentation } from "../src/remote-tools.js";
import { createAntigravityNestedExtraRenderers } from "../src/discovery-tools.js";
import { renderAntigravityWorkingLine, workingFrameKey } from "../src/working.js";

const THEME_PATH = resolve("extensions/antigravity-ui/themes/antigravity-pi.json");
const SGR_RE = /\x1b\[[0-9;]*m/;

const themeModule = await import(
  pathToFileURL(resolve("node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js")).href
) as {
  initTheme: (name?: string, watch?: boolean) => void;
  loadThemeFromPath: (path: string, mode?: "truecolor" | "256color") => Theme;
  setThemeInstance: (theme: Theme) => void;
};

afterAll(() => {
  themeModule.initTheme("dark", false);
});

describe("antigravity-ui theme and header", () => {
  test("theme JSON declares all 56 color tokens and loads in truecolor and 256color", () => {
    const raw = JSON.parse(readFileSync(THEME_PATH, "utf8")) as {
      name: string;
      vars: Record<string, string>;
      colors: Record<string, string>;
      export: Record<string, string>;
    };
    const ref = JSON.parse(readFileSync(resolve("extensions/codex-ui/themes/codex-pi.json"), "utf8")) as {
      colors: Record<string, string>;
    };
    assert.equal(raw.name, ANTIGRAVITY_THEME_NAME);
    assert.deepEqual(Object.keys(raw.colors).sort(), Object.keys(ref.colors).sort());
    assert.equal(raw.colors.userMessageBg, "");
    assert.equal(raw.vars.userBg, "#232934");
    assert.equal(raw.export.cardBg, "userBg");

    for (const mode of ["truecolor", "256color"] as const) {
      const loaded = themeModule.loadThemeFromPath(THEME_PATH, mode);
      assert.equal(loaded.name, ANTIGRAVITY_THEME_NAME);
      assert.equal(loaded.getBgAnsi("userMessageBg"), "\x1b[49m");
    }
  });

  test("header adapts cleanly across wide, medium, narrow, tiny widths and NO_COLOR=1", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    const header = new AntigravityHeader({
      version: "1.9.1",
      cwd: "/Users/demo/workspace/very/long/nested/project/path",
      home: "/Users/demo",
      getModelId: () => "gpt-5.4",
      getThinkingLevel: () => "high",
      getBranch: () => "feat/antigravity-ui",
      getKeybindings: () => ({
        getKeys: (action: string) => (action === "app.thinking.cycle" ? ["shift+tab"] : ["ctrl+o"]),
      } as unknown as Pick<KeybindingsManager, "getKeys">),
      getTheme: () => theme,
    });

    const wide = header.render(100);
    assert.equal(wide.length, 5);
    assert.ok(stripTerminalSequences(wide.join("\n")).includes("▄▀▀▄"));
    assert.ok(stripTerminalSequences(wide.join("\n")).includes("Welcome to Pi"));

    const medium = header.render(64);
    assert.equal(medium.length, 5);
    assert.ok(stripTerminalSequences(medium.join("\n")).includes("▄▀▀▄"));

    const narrow = header.render(46);
    assert.equal(narrow.length, 2);
    assert.ok(stripTerminalSequences(narrow[0] ?? "").includes("▴ Pi"));

    const tiny = header.render(20);
    assert.equal(tiny.length, 1);

    for (const width of [12, 20, 28, 46, 59, 60, 79, 80, 100, 140]) {
      for (const line of header.render(width)) {
        assert.ok(visibleWidth(line) <= width, `header overflow at width=${width}`);
      }
    }

    withEnv({ NO_COLOR: "1" }, () => {
      header.invalidate();
      for (const width of [20, 46, 60, 100]) {
        for (const line of header.render(width)) {
          assert.equal(SGR_RE.test(line), false, `header leaked SGR under NO_COLOR at width=${width}`);
          assert.ok(visibleWidth(line) <= width);
        }
      }
    });
  });
});

describe("antigravity-ui divider, editor, and cursor/mouse invariants", () => {
  test("top and bottom dividers keep !! shell and upward scroll coexisting at 46 cols under NO_COLOR=1", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    withEnv({ NO_COLOR: "1" }, () => {
      const paint = agPaint(theme);
      const top = composeDivider({
        width: 46,
        left: topLeftLabelVariants(paint, { hiddenAbove: 3, bashMode: true, noContextBash: true }),
        right: thinkingLabelVariants(paint, "high"),
        ruleStyle: "bash",
        paint,
      });
      assert.equal(visibleWidth(top), 46);
      assert.equal(SGR_RE.test(top), false);
      assert.ok(top.includes("!!"));
      assert.ok(top.includes("↑ 3"));

      const bottom = renderHorizonBottomDivider({
        width: 46,
        left: [paint.fg("muted", "↓ 2 more")],
        usage: { tokens: 84_200, contextWindow: 200_000, percent: 42 },
        bashMode: false,
        lastRowEnd: 0,
        empty: true,
        paint,
      });
      assert.equal(visibleWidth(bottom), 46);
      assert.equal(SGR_RE.test(bottom), false);
      assert.ok(bottom.includes("58%"));
      assert.ok(bottom.includes("━"));
      assert.ok(bottom.includes("─"));
    });
  });

  test("editor aligns mouse coordinates with left gutter and preserves cursor APC markers", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    const tuiStub = {
      requestRender() {},
      getShowHardwareCursor: () => false,
      terminal: { rows: 40, columns: 100 },
    } as unknown as TUI;
    const editorTheme: EditorTheme = {
      borderColor: (s: string) => s,
      selectList: {
        selectedPrefix: (s: string) => s,
        selectedText: (s: string) => s,
        description: (s: string) => s,
        scrollInfo: (s: string) => s,
        noMatch: (s: string) => s,
      },
    };
    const keybindingsStub = {
      matches: () => false,
      getKeys: () => [],
    } as unknown as KeybindingsManager;

    const editor = new AntigravityEditor(
      tuiStub,
      editorTheme,
      keybindingsStub,
      () => theme,
      undefined,
      undefined,
      {
        getThinkingLevel: () => "max",
        getContextUsage: () => ({ tokens: 84_200, contextWindow: 200_000, percent: 42 }),
      },
    );

    const emptyLines = editor.render(100);
    assert.equal(visibleWidth(emptyLines[0]!), 100);
    assert.equal(visibleWidth(emptyLines[emptyLines.length - 1]!), 100);
    assert.ok(stripTerminalSequences(emptyLines[0]!).includes("thinking ▰▰▰▰▰▰ max"));
    assert.ok(stripTerminalSequences(emptyLines[emptyLines.length - 1]!).includes("◑ 58% · 116k"));
    assert.ok(stripTerminalSequences(emptyLines[1]!).includes("> Ask anything"));

    // Verify !! shell draft detection and amber divider badge + amber `>` prompt.
    editor.setText("!!git status");
    const bangLines = editor.render(100);
    assert.ok(stripTerminalSequences(bangLines[0]!).includes("!! shell · no context"));
    assert.ok(stripTerminalSequences(bangLines[1]!).includes("> !!git status"));
    assert.ok(bangLines[1]!.includes(theme.fg("bashMode", ">")));

    // Verify NO_COLOR emits zero SGR across all editor rows.
    withEnv({ NO_COLOR: "1" }, () => {
      const ncLines = editor.render(80);
      for (const line of ncLines) {
        assert.equal(SGR_RE.test(line), false, `editor leaked SGR under NO_COLOR: ${JSON.stringify(line)}`);
        assert.ok(visibleWidth(line) <= 80);
      }
    });
  });

  test("Yield-to-Text collapses top thinking, folds healthy bottom dial, retains low-context alerts, and hides footer hints without reflowing speed badges", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    const tuiStub = {
      requestRender() {},
      getShowHardwareCursor: () => false,
      terminal: { rows: 40, columns: 100 },
    } as unknown as TUI;
    const editorTheme: EditorTheme = {
      borderColor: (s: string) => s,
      selectList: {
        selectedPrefix: (s: string) => s,
        selectedText: (s: string) => s,
        description: (s: string) => s,
        scrollInfo: (s: string) => s,
        noMatch: (s: string) => s,
      },
    };
    const keybindingsStub = { matches: () => false, getKeys: () => [] } as unknown as KeybindingsManager;

    let usage: { tokens: number | null; contextWindow: number; percent: number | null } = {
      tokens: 84_320,
      contextWindow: 272_000,
      percent: 31,
    };
    const editor = new AntigravityEditor(
      tuiStub,
      editorTheme,
      keybindingsStub,
      () => theme,
      undefined,
      undefined,
      {
        getThinkingLevel: () => "xhigh",
        getContextUsage: () => usage,
      },
    );

    // Healthy long single-line draft yields top to meter, bottom to single dial, and footer hints while keeping ultrafast intact.
    editor.setText("d".repeat(88));
    const crowded = editor.render(100);
    const crowdedTop = stripTerminalSequences(crowded[0]!);
    const crowdedBottom = stripTerminalSequences(crowded[crowded.length - 1]!);
    assert.ok(crowdedTop.includes("▰▰▰▰▰▱"));
    assert.equal(crowdedTop.includes("thinking"), false);
    assert.ok(crowdedBottom.includes("◕"));
    assert.equal(crowdedBottom.includes("69%"), false);

    const footerBase = {
      width: 84,
      modelId: "gpt-6.3-astra",
      cwd: "/Users/demo/Code/pi-ext",
      home: "/Users/demo",
      branch: "main",
      bashMode: false,
      status: "",
      speed: { tier: "ultrafast" as const, iconStyle: "unicode" as const },
      thinkingKey: "shift+tab",
      expandKey: "ctrl+o",
      submitKey: "enter",
      clearKey: "ctrl+c",
      theme,
    };
    const idleFooter = stripTerminalSequences(renderAntigravityFooter({
      ...footerBase,
      composer: { width: 84, lastRowEnd: 0, empty: true },
    }).join("\n"));
    const yieldedFooter = stripTerminalSequences(renderAntigravityFooter({
      ...footerBase,
      composer: { width: 84, lastRowEnd: 80, empty: false },
    }).join("\n"));
    assert.ok(idleFooter.includes("shift+tab Thinking"));
    assert.equal(yieldedFooter.includes("shift+tab"), false);
    // At 84 cols, ultrafast compacts to `↯↯ ultra`; yielding hints must not expand it back to `ultrafast`.
    assert.equal(yieldedFooter.trimEnd(), idleFooter.slice(0, idleFooter.indexOf("shift+tab")).trimEnd());
    assert.ok(yieldedFooter.includes("↯↯ ultra"));
    assert.equal(yieldedFooter.includes("ultrafast"), false);

    // High remaining context (90% left at 100 cols) keeps the waterline bead visible outside the right label.
    usage = { tokens: 20_000, contextWindow: 200_000, percent: 10 };
    editor.setText("");
    const highBottom = stripTerminalSequences(editor.render(100).at(-1)!);
    assert.ok(highBottom.includes("● 90% · 180k"));
    assert.ok(highBottom.includes("━"));

    // Low remaining context (<=30%) retains dial + percent even while crowded.
    usage = { tokens: 204_000, contextWindow: 272_000, percent: 75 };
    editor.setText("d".repeat(88));
    const lowCrowded = editor.render(100);
    const lowBottom = stripTerminalSequences(lowCrowded[lowCrowded.length - 1]!);
    assert.ok(lowBottom.includes("◔ 25%"));
    assert.equal(lowBottom.includes("68k"), false);

    // Post-compact unknown tokens show dashed rail and dotted dial.
    usage = { tokens: null, contextWindow: 272_000, percent: null };
    editor.setText("");
    const compactBottom = stripTerminalSequences(editor.render(100).at(-1)!);
    assert.ok(compactBottom.includes("◌ compacted · —"));
    assert.ok(compactBottom.includes("╌"));
  });
});

describe("antigravity-ui footer, working, markdown, and tool cache contracts", () => {
  test("footer never slices double-bolt speed badges across widths 20..140", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    for (const tier of ["priority", "ultrafast"] as const) {
      for (const iconStyle of ["nf-md", "unicode"] as const) {
        const expected = getSpeedIcon(tier, iconStyle);
        const single = getSpeedIcon("priority", iconStyle);
        for (let w = 20; w <= 140; w++) {
          const lines = renderAntigravityFooter({
            width: w,
            modelId: "gpt-5.4",
            cwd: "/Users/demo/Code/pi-ext",
            home: "/Users/demo",
            branch: "main",
            bashMode: false,
            status: "",
            speed: { tier, iconStyle },
            thinkingKey: "shift+tab",
            expandKey: "ctrl+o",
            submitKey: "enter",
            clearKey: "ctrl+c",
            theme,
          });
          for (const line of lines) {
            assert.ok(visibleWidth(line) <= w, `footer overflow at width=${w}`);
          }
          const joined = stripTerminalSequences(lines.join("\n"));
          assert.ok(joined.includes(expected), `missing ${expected} at width=${w}`);
          if (tier === "ultrafast") {
            assert.equal(joined.split(single).length - 1, 2, `split double bolt at width=${w}`);
          }
        }
      }
    }
  });

  test("working indicator deduplicates frameKey, filters non-t/s rates, and degrades under NO_COLOR and REDUCED_MOTION", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    assert.equal(workingFrameKey(0, 0), workingFrameKey(79, 0));
    assert.notEqual(workingFrameKey(0, 0), workingFrameKey(80, 0));
    assert.equal(workingFrameKey(0, 1410), workingFrameKey(0, 1440));

    // Early "≈5 tok" rate stub must not duplicate "↓ 64 tokens".
    const early = stripTerminalSequences(renderAntigravityWorkingLine({
      width: 100,
      elapsed: 400,
      streamTokens: 64,
      rate: "≈5 tok",
      interruptKey: "esc",
      theme,
    }));
    assert.ok(early.includes("↓ 64 tokens"));
    assert.equal(early.includes("≈5 tok"), false);

    // Real "t/s" rate displays alongside token count.
    const steady = stripTerminalSequences(renderAntigravityWorkingLine({
      width: 100,
      elapsed: 4000,
      streamTokens: 1400,
      rate: "≈118 t/s",
      interruptKey: "esc",
      theme,
    }));
    assert.ok(steady.includes("≈118 t/s"));

    withEnv({ NO_COLOR: "1" }, () => {
      const ncLine = renderAntigravityWorkingLine({
        width: 80,
        elapsed: 400,
        streamTokens: 600,
        rate: "≈90 t/s",
        interruptKey: "esc",
        theme,
      });
      assert.equal(SGR_RE.test(ncLine), false);
      assert.ok(ncLine.includes("━") && ncLine.includes("─"));
    });

    withEnv({ REDUCED_MOTION: "1" }, () => {
      assert.equal(workingFrameKey(0, 0), workingFrameKey(800, 0));
      const reduced = stripTerminalSequences(renderAntigravityWorkingLine({
        width: 80,
        elapsed: 400,
        streamTokens: 0,
        interruptKey: "esc",
        theme,
      }));
      assert.ok(reduced.includes("▴"));
    });
  });

  test("mounted edit diff invalidates on single-token borderMuted mutation and NO_COLOR toggle", () => {
    themeModule.initTheme("dark", false);
    const registered = new Map<string, any>();
    const piStub = {
      on() {},
      registerTool(def: any) { registered.set(def.name, def); },
    } as unknown as ExtensionAPI;
    registerTools(antigravityTools, piStub);
    const editTool = registered.get("edit");
    assert.ok(editTool);

    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor") as any;
    const diffText = "@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n";
    const result = { content: [{ type: "text", text: "ok" }], details: { diff: diffText, firstChangedLine: 1 } };
    const ctxMounted: any = { state: {}, isError: false, outputPad: 0, expanded: false, executionStarted: true };
    editTool.renderCall({ path: "src/retry.ts" }, theme, ctxMounted);
    const mountedComp = editTool.renderResult(result, { expanded: false, isPartial: false }, theme, ctxMounted);
    ctxMounted.lastComponent = mountedComp;
    assert.ok(mountedComp.render(80).join("\n").includes("38;2;44;51;62"));

    const origFg = theme.fg.bind(theme);
    theme.fg = (token: string, text: string) =>
      token === "borderMuted" ? `\x1b[38;2;255;0;255m${text}\x1b[39m` : origFg(token, text);

    mountedComp.invalidate();
    const afterMounted = mountedComp.render(80);
    const ctxFresh: any = { state: {}, isError: false, outputPad: 0, expanded: false, executionStarted: true };
    editTool.renderCall({ path: "src/retry.ts" }, theme, ctxFresh);
    const afterFresh = editTool.renderResult(result, { expanded: false, isPartial: false }, theme, ctxFresh).render(80);
    assert.deepEqual(afterMounted, afterFresh);
    assert.ok(afterMounted.join("\n").includes("38;2;255;0;255"));

    withEnv({ NO_COLOR: "1" }, () => {
      mountedComp.invalidate();
      const ncLines = mountedComp.render(80);
      assert.equal(SGR_RE.test(ncLines.join("\n")), false);
      assert.ok(ncLines.join("\n").includes("│"));
    });
  });

  test("markdown prefixes, user Razor Strip layout, nested PowerShell syntax fingerprint, and extension registration", () => {
    assert.equal(formatAntigravityMarkdown("hello", { messageType: "user" }), "**>** hello");
    assert.equal(formatAntigravityMarkdown("world", { messageType: "assistant" }), "✦ world");
    assert.equal(formatAntigravityMarkdown("hmm", { messageType: "assistant-thinking" }), "✧ hmm");

    const nested = createAntigravityNestedExtraRenderers();
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    assert.notEqual(
      nested.get("powershell")!.themeFingerprint(theme),
      nested.get("grep")!.themeFingerprint(theme),
    );

    const mdTheme = {
      heading: (t: string) => theme.fg("mdHeading", t),
      link: (t: string) => theme.fg("mdLink", t),
      linkUrl: (t: string) => theme.fg("mdLinkUrl", t),
      code: (t: string) => theme.fg("mdCode", t),
      codeBlock: (t: string) => theme.fg("mdCodeBlock", t),
      codeBlockBorder: (t: string) => theme.fg("mdCodeBlockBorder", t),
      quote: (t: string) => theme.fg("mdQuote", t),
      quoteBorder: (t: string) => theme.fg("mdQuoteBorder", t),
      hr: (t: string) => theme.fg("mdHr", t),
      listBullet: (t: string) => theme.fg("mdListBullet", t),
      bold: (t: string) => theme.bold(t),
      italic: (t: string) => theme.italic(t),
      strikethrough: (t: string) => theme.strikethrough(t),
      underline: (t: string) => theme.underline(t),
    };
    const renderUser = (source: string, width: number, activeTheme: Theme) => {
      const md = new Markdown(
        source,
        1,
        1,
        mdTheme,
        {
          color: (content) => activeTheme.fg("userMessageText", content),
          bgColor: (content) => activeTheme.bg("userMessageBg", content),
        },
        {
          preserveOrderedListMarkers: true,
          preserveBackslashEscapes: true,
          transform: (text, availableWidth) => formatAntigravityMarkdown(text, { messageType: "user", availableWidth }, activeTheme),
        },
      );
      return md.render(width);
    };

    // Single-line user message renders a compact 1-row `#232934` Razor Strip with transparent paddingY rows.
    const single = renderUser("同意", 60, theme);
    assert.equal(single.length, 3);
    assert.equal(single[0]!.includes("48;2;35;41;52"), false);
    assert.equal(single[2]!.includes("48;2;35;41;52"), false);
    assert.ok(single[1]!.includes("\x1b[48;2;35;41;52m"));
    assert.ok(stripTerminalSequences(single[1]!).startsWith(" ▎ > 同意"));
    assert.equal(visibleWidth(single[1]!), 60);

    // Multiline + inline code + blank line + bullet/ordered lists stay flush to right edge even when wrapped at 48 cols.
    const multiSample = [
      "帮我顺便检查下多行历史消息和 Markdown 渲染效果：",
      "第二行保持清晰可读，行内代码 `userMessageBg` 也不发糊。",
      "",
      "- 列表项 1：验证块级 Markdown 不被破坏",
      "1. 编号项：验证窄屏折行对齐",
    ].join("\n");
    for (const width of [80, 48]) {
      const rows = renderUser(multiSample, width, theme);
      const bodyRows = rows.slice(1, -1);
      assert.ok(bodyRows.length >= 5);
      for (const row of bodyRows) {
        assert.equal(visibleWidth(row), width);
        assert.ok(row.includes("\x1b[48;2;35;41;52m"), `missing strip bg at width=${width}: ${JSON.stringify(row)}`);
        assert.ok(stripTerminalSequences(row).startsWith(" ▎"), `missing left rail at width=${width}: ${JSON.stringify(row)}`);
      }
    }

    // Fenced code blocks, GFM tables, link refs (single & wrapped), indented code, blockquotes, and overlong paths stay intact.
    const fenced = renderUser("Check:\n\n```ts\nconst x = 1;\n```", 60, theme).map(stripTerminalSequences).join("\n");
    assert.ok(fenced.includes("▎ > Check:"));
    assert.ok(fenced.includes("const x = 1;"));
    const tableOut = renderUser("a | b\n--- | ---\n1 | 2", 60, theme).map(stripTerminalSequences).join("\n");
    assert.ok(tableOut.includes("┌") && tableOut.includes("▎ >"));
    const refRows = renderUser("[docs]:\n  https://pi.dev\n\nSee [docs].", 60, theme);
    const refOut = refRows.map(stripTerminalSequences).join("\n");
    assert.equal(refOut.includes("[docs]:"), false);
    const refContentRow = refRows.find((row) => stripTerminalSequences(row).includes("▎ > See docs"));
    assert.ok(refContentRow);
    const refBgEnd = refContentRow.indexOf("\x1b[49m", 5);
    assert.equal(visibleWidth(stripTerminalSequences(refContentRow.slice(0, refBgEnd))), 59);

    // Overlong inline-code file path splits cleanly across rows with continuous rail and exact full-width strip.
    const longPathRows = renderUser(
      "Check `extensions/antigravity-ui/__tests__/antigravity-ui.test.ts` please",
      48,
      theme,
    ).slice(1, -1);
    assert.equal(longPathRows.length, 2);
    for (const row of longPathRows) {
      assert.equal(visibleWidth(row), 48);
      assert.ok(stripTerminalSequences(row).startsWith(" ▎"));
      assert.ok(row.includes("\x1b[48;2;35;41;52m"));
      const bgEnd = row.indexOf("\x1b[49m", 5);
      assert.equal(visibleWidth(stripTerminalSequences(row.slice(0, bgEnd))), 47);
    }
    assert.ok(stripTerminalSequences(longPathRows[0]!).includes("▎ > Check extensions/"));

    // Inline code containing `__tests__` and leading underscore emphasis both fill the full 47-col strip.
    for (const sample of ["Check `src/__tests__/index.ts` please", "_important_ change", "__important__ change"]) {
      const sampleRows = renderUser(sample, 48, theme).slice(1, -1);
      assert.equal(sampleRows.length, 1);
      const sampleBgEnd = sampleRows[0]!.indexOf("\x1b[49m", 5);
      assert.equal(visibleWidth(stripTerminalSequences(sampleRows[0]!.slice(0, sampleBgEnd))), 47);
    }

    // Consecutive indented code lines and consecutive blockquote lines keep their original grouping without injected blank lines.
    const indentedRows = renderUser("    line1\n    line2", 60, theme).map((r) => stripTerminalSequences(r).trim());
    const idx1 = indentedRows.indexOf("line1");
    assert.ok(idx1 >= 0 && indentedRows[idx1 + 1] === "line2");
    const quoteRows = renderUser("> q1\n> q2", 60, theme).map((r) => stripTerminalSequences(r).trim());
    const qIdx = quoteRows.findIndex((r) => r.includes("q1"));
    assert.ok(qIdx >= 0 && quoteRows[qIdx + 1]!.includes("q2"));

    // Star-bullet lists keep both markers (never turned into cross-line italic) and keep `>` on the opening item.
    const starList = renderUser("* first\n* second", 48, theme).slice(1, -1).map(stripTerminalSequences);
    assert.equal(starList.length, 2);
    assert.ok(starList[0]!.startsWith(" ▎ > - first"));
    assert.ok(starList[1]!.startsWith(" ▎   - second"));

    // 256color theme uses indexed 48;5 background instead of truecolor 48;2.
    const theme256 = themeModule.loadThemeFromPath(THEME_PATH, "256color");
    const strip256 = formatAntigravityMarkdown("hello", { messageType: "user", availableWidth: 40 }, theme256);
    assert.ok(strip256.includes("\x1b[48;5;"));
    assert.equal(strip256.includes("\x1b[48;2;"), false);

    // NO_COLOR=1 emits zero ANSI and renders literal `> ` rather than a blockquote.
    withEnv({ NO_COLOR: "1" }, () => {
      const ncFormatted = createAntigravityMarkdownTransformer(() => theme)("同意", { messageType: "user", availableWidth: 50 });
      assert.equal(SGR_RE.test(ncFormatted), false);
      assert.equal(ncFormatted, "**>** 同意");
      const ncRendered = new Markdown(
        ncFormatted,
        1,
        1,
        {
          heading: (t) => t,
          link: (t) => t,
          linkUrl: (t) => t,
          code: (t) => t,
          codeBlock: (t) => t,
          codeBlockBorder: (t) => t,
          quote: (t) => t,
          quoteBorder: (t) => `│ ${t}`,
          hr: (t) => t,
          listBullet: (t) => t,
          bold: (t) => t,
          italic: (t) => t,
          strikethrough: (t) => t,
          underline: (t) => t,
        },
      ).render(50);
      assert.equal(ncRendered[1]!.trim(), "> 同意");
    });

    const registeredTools: string[] = [];
    const piStub = {
      on() {},
      registerTool(def: { name: string }) { registeredTools.push(def.name); },
      registerCommand() {},
      registerShortcut() {},
      registerFlag() {},
      registerMarkdownTransformer() {},
      registerToolRenderer() {},
      getThinkingLevel: () => "off",
      events: { on() {}, emit() {} },
    } as unknown as ExtensionAPI;
    antigravityUiExtension(piStub);
    assert.deepEqual(registeredTools.sort(), ["bash", "edit", "read", "write"]);
    assert.equal(typeof AntigravityFooter, "function");

    // Completed parent codemode script with child failures keeps `▸` in warning color (never `⊘`).
    const paint = {
      theme,
      noColor: false,
      fg: (tok: Parameters<Theme["fg"]>[0], text: string) => theme.fg(tok, text),
      bg: (tok: Parameters<Theme["bg"]>[0], text: string) => theme.bg(tok, text),
      bold: (text: string) => theme.bold(text),
    };
    const partialHeading = antigravityToolPresentation.scriptHeading(
      {
        status: "completed",
        durationMs: 250,
        totalCalls: 9,
        okCount: 8,
        runningCount: 0,
        errorCount: 1,
        cancelledCount: 0,
        unknownCount: 0,
        incomplete: false,
        hasFailures: true,
      },
      paint,
      80,
    );
    assert.ok(stripTerminalSequences(partialHeading).startsWith("▸ Script completed"));
    assert.ok(partialHeading.includes(theme.fg("warning", "▸")));
    assert.equal(stripTerminalSequences(partialHeading).includes("⊘"), false);

    // Wide inspector scrolls the left call list to keep selected call visible (S1).
    const manyCalls = Array.from({ length: 20 }, (_, i) => ({
      id: `c-${i + 1}`,
      parentId: "p",
      name: `tool_${i + 1}`,
      args: {},
      argsComplete: true,
      status: "ok" as const,
      depth: 0,
      revision: 1,
      model: false,
    }));
    const wideFrame = antigravityToolPresentation.inspectorFrame(
      {
        title: "Script inspector",
        status: "completed",
        durationMs: 200,
        tab: "Calls",
        calls: manyCalls,
        formatCallName: (c) => c.name,
        selected: 15,
        scroll: 0,
        detail: ["detail for tool_16"],
        footer: ["Tab: view", "Esc: close"],
        width: 120,
        height: 20,
      },
      paint,
    ).map(stripTerminalSequences).join("\n");
    assert.match(wideFrame, /▸ tool_16/);

    // Read separates host continuation notices from source line counts and expanded numbering (S2).
    const cache = new ToolRenderCache();
    const member1: any = {
      id: "r1",
      cache: cache.scope(),
      path: "src/app.ts",
      fullPath: "/repo/src/app.ts",
      offset: 10,
      limit: 1,
      status: "completed",
      content: [{ type: "text", text: "const x = 10;\n\n[90 more lines in file. Use offset=11 to continue.]" }],
      revision: 1,
    };
    member1.group = { members: [member1], version: 1 };
    const readSmall = renderAntigravityReadGroup(member1, true, theme, 100, "ctrl+o").map(stripTerminalSequences).join("\n");
    assert.match(readSmall, /L10–10 · 1 line\b/);
    assert.match(readSmall, /10\s+const x = 10;/);
    assert.match(readSmall, /\[90 more lines in file\. Use offset=11 to continue\.\]/);
    assert.doesNotMatch(readSmall, /\b12\s+\[90 more lines/);

    const body45 = Array.from({ length: 45 }, (_, i) => `line ${i + 1}`).join("\n");
    const member45: any = {
      id: "r45",
      cache: cache.scope(),
      path: "src/big.ts",
      fullPath: "/repo/src/big.ts",
      offset: 1,
      limit: 45,
      status: "completed",
      content: [{ type: "text", text: `${body45}\n\n[55 more lines in file. Use offset=46 to continue.]` }],
      revision: 1,
    };
    member45.group = { members: [member45], version: 1 };
    const readBig = renderAntigravityReadGroup(member45, true, theme, 100, "ctrl+o").map(stripTerminalSequences).join("\n");
    assert.match(readBig, /L1–45 · 45 lines\b/);
    assert.match(readBig, /… \+5 lines/);
    assert.match(readBig, /\[55 more lines in file\. Use offset=46 to continue\.\]/);

    // Preserve a real trailing blank line within a bounded offset/limit slice (S3).
    const memberBlankTail: any = {
      id: "r-blank",
      cache: cache.scope(),
      path: "src/blank.ts",
      fullPath: "/repo/src/blank.ts",
      offset: 1,
      limit: 2,
      status: "completed",
      content: [{ type: "text", text: "alpha\n\n\n[1 more lines in file. Use offset=3 to continue.]" }],
      revision: 1,
    };
    memberBlankTail.group = { members: [memberBlankTail], version: 1 };
    const readBlankTail = renderAntigravityReadGroup(memberBlankTail, true, theme, 100, "ctrl+o").map(stripTerminalSequences).join("\n");
    assert.match(readBlankTail, /L1–2 · 2 lines\b/);
    assert.match(readBlankTail, /\b1\s+alpha/);
    assert.match(readBlankTail, /│\s+2\b/);
    assert.match(readBlankTail, /\[1 more lines in file\. Use offset=3 to continue\.\]/);
  });
});

describe("antigravity-ui skill UI (Quiet Swiss menu + A1 mention, bar, sent Razor Strip, and Loaded card)", () => {
  test("Quiet Swiss dropdown aligns bare names, scope badges, ellipsis truncation, and NO_COLOR=1", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    const view = {
      prefix: "$",
      items: [
        { value: "$release-check", label: "$release-check", description: "[project] · manual Run release checklist and version tagging verification." },
        { value: "$verify-aside", label: "$verify-aside", description: "[project] · (in use) Verify runtime invariants and UI layout." },
        { value: "$animation", label: "$animation", description: "[user] Offline video, motion graphics, and animated film production using code and 3D." },
      ],
      selectedIndex: 0,
      maxVisible: 5,
      startIndex: 0,
      endIndex: 3,
    };

    const menu = renderAntigravitySkillDropdown(view, 92, theme);
    assert.ok(menu);
    assert.equal(menu.itemCount, 3);
    assert.equal(menu.lines.length, 4); // 3 items + footer

    const plain = menu.lines.map(stripTerminalSequences);
    assert.ok(plain[0]!.startsWith(" ▸ release-check"));
    assert.ok(!plain[0]!.includes("$release-check"), "dropdown omits repetitive $ prefix");
    assert.ok(plain[0]!.includes("manual ·"));
    assert.ok(plain[1]!.includes("active ·"));
    assert.ok(plain[2]!.includes("user ·"));
    assert.ok(plain[2]!.trimEnd().endsWith("…"), "long descriptions truncate with ellipsis");
    assert.ok(plain[3]!.startsWith("   1 of 3"));

    for (const width of [20, 36, 54, 92, 120]) {
      const rendered = renderAntigravitySkillDropdown(view, width, theme);
      assert.ok(rendered);
      for (const line of rendered.lines) {
        assert.equal(visibleWidth(line), width, `dropdown row width mismatch at ${width}`);
      }
    }

    // Non-skill prefixes fall back to host SelectList rendering.
    assert.equal(renderAntigravitySkillDropdown({ ...view, prefix: "/" }, 92, theme), undefined);

    // Ordinary descriptions beginning with "manually..." are not misparsed as a `manual` tag.
    const manualDescMenu = renderAntigravitySkillDropdown(
      {
        prefix: "$",
        items: [{ value: "$audit", label: "$audit", description: "[user] manually review a release" }],
        selectedIndex: 0,
        maxVisible: 5,
        startIndex: 0,
        endIndex: 1,
      },
      92,
      theme,
    );
    assert.ok(manualDescMenu);
    const manualDescPlain = stripTerminalSequences(manualDescMenu.lines[0]!);
    assert.ok(manualDescPlain.includes(" user · manually review a release"));

    withEnv({ NO_COLOR: "1" }, () => {
      const ncMenu = renderAntigravitySkillDropdown(view, 80, theme);
      assert.ok(ncMenu);
      for (const line of ncMenu.lines) {
        assert.equal(SGR_RE.test(line), false, "dropdown leaked SGR under NO_COLOR=1");
        assert.equal(visibleWidth(line), 80);
      }
    });
  });

  test("editor mention spans hide $ outside cursor, reveal $ inside fake cursor, and support chip/none/256color/NO_COLOR", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    const theme256 = themeModule.loadThemeFromPath(THEME_PATH, "256color");

    const fgSpans = resolveAntigravityMentionSpans({
      theme,
      style: { paint: "fg", cjkAutoTrigger: true, showBar: true },
      rawText: "$verify-aside",
      name: "verify-aside",
      manualOnly: false,
    });
    assert.ok(fgSpans && fgSpans.length === "$verify-aside".length);
    assert.equal(fgSpans[0]!.replaceText, " ");

    const renderedAtRest = paintLineSpans("$verify-aside ok", fgSpans);
    assert.equal(stripTerminalSequences(renderedAtRest), " verify-aside ok");
    assert.equal(visibleWidth(renderedAtRest), visibleWidth("$verify-aside ok"));
    assert.ok(renderedAtRest.includes("\x1b[3m"), "name uses italic");
    assert.ok(renderedAtRest.includes("\x1b[58;2;94;106;122m"), "truecolor uses neutral slate gray underline");
    assert.ok(!renderedAtRest.includes("\x1b[0m"), "never emits full SGR reset");

    // When cursor lands directly on `$`, FAKE_CURSOR preserves literal `$`.
    const withCursorOnSigil = "\x1b_pi:fc\x07$\x1b_pi:/fc\x07verify-aside";
    const renderedWithCursor = paintLineSpans(withCursorOnSigil, fgSpans);
    assert.ok(renderedWithCursor.startsWith("\x1b_pi:fc\x07$\x1b_pi:/fc\x07"));

    // Full-width sigils (`＄`, `￥`) preserve their 2-cell width when visually hidden.
    const fullWidthSpans = resolveAntigravityMentionSpans({
      theme,
      style: { paint: "fg", cjkAutoTrigger: true, showBar: true },
      rawText: "＄foo",
      name: "foo",
      manualOnly: false,
    });
    assert.ok(fullWidthSpans && fullWidthSpans[0]!.replaceText === "  ");
    const renderedFullWidth = paintLineSpans("＄foo ok", fullWidthSpans);
    assert.equal(stripTerminalSequences(renderedFullWidth), "  foo ok");
    assert.equal(visibleWidth(renderedFullWidth), visibleWidth("＄foo ok"));

    // Chip mode adds selectedBg and restores `\x1b[49m`.
    const chipSpans = resolveAntigravityMentionSpans({
      theme,
      style: { paint: "chip", cjkAutoTrigger: true, showBar: true },
      rawText: "$verify-aside",
      name: "verify-aside",
      manualOnly: false,
    });
    assert.ok(chipSpans);
    assert.ok(chipSpans[1]!.open.includes(theme.getBgAnsi("selectedBg")));
    assert.ok(chipSpans[1]!.close.includes("\x1b[49m"));

    // 256color omits SGR 58;2 while keeping standard underline `\x1b[4m`.
    const spans256 = resolveAntigravityMentionSpans({
      theme: theme256,
      style: { paint: "fg", cjkAutoTrigger: true, showBar: true },
      rawText: "$verify-aside",
      name: "verify-aside",
      manualOnly: false,
    });
    assert.ok(spans256 && !spans256.some((s) => s.open.includes("58;2")));

    // style=none and NO_COLOR=1 skip painting entirely.
    assert.equal(
      resolveAntigravityMentionSpans({
        theme,
        style: { paint: "none", cjkAutoTrigger: true, showBar: true },
        rawText: "$verify-aside",
        name: "verify-aside",
        manualOnly: false,
      }),
      undefined,
    );
    assert.ok(resolveAntigravityActiveTriggerPaint(theme, { paint: "fg", cjkAutoTrigger: true, showBar: true }));

    withEnv({ NO_COLOR: "1" }, () => {
      assert.equal(
        resolveAntigravityMentionSpans({
          theme,
          style: { paint: "fg", cjkAutoTrigger: true, showBar: true },
          rawText: "$verify-aside",
          name: "verify-aside",
          manualOnly: false,
        }),
        undefined,
      );
      assert.equal(
        resolveAntigravityActiveTriggerPaint(theme, { paint: "fg", cjkAutoTrigger: true, showBar: true }),
        undefined,
      );
    });
  });

  test("quiet active skills bar, sent user mention, and synced Loaded transcript card obey layout and NO_COLOR=1", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    const mentions = [
      { start: 0, end: 14, name: "release-check", manualOnly: true },
      { start: 15, end: 28, name: "verify-aside", manualOnly: false },
    ];

    const barWide = renderAntigravityActiveSkillsBar({ theme, width: 80, mentions });
    assert.equal(barWide.length, 1);
    assert.equal(stripTerminalSequences(barWide[0]!), "   ◦ will load  release-check (manual) · verify-aside");
    assert.ok(!barWide[0]!.includes("\x1b[4m"), "quiet bar has no underline");

    const barCompact = renderAntigravityActiveSkillsBar({ theme, width: 36, mentions });
    assert.equal(stripTerminalSequences(barCompact[0]!), "   ◦ will load  2 skills");
    assert.deepEqual(renderAntigravityActiveSkillsBar({ theme, width: 20, mentions }), []);

    // Sent user mention strips `$`, wraps in backticks for LaTeX safety, and restores userMessageText.
    const sent = formatAntigravitySentUserMention(
      { rawText: "$verify-aside", name: "verify-aside", manualOnly: false },
      theme,
    );
    assert.ok(sent && sent.startsWith("`") && sent.endsWith(theme.getFgAnsi("userMessageText")));
    assert.equal(stripTerminalSequences(sent.replace(/`/g, "")), "verify-aside");
    assert.ok(sent.includes("\x1b[3m") && sent.includes("\x1b[58;2;118;132;152m"));

    // Synced `• Loaded N skill(s)` transcript card keeps structure in collapsed and expanded states.
    const skills = [
      { name: "release-check", location: "/Users/demo/workspace/.pi/skills/release-check/SKILL.md", bytes: 163, status: "loaded" as const, manualOnly: true },
      { name: "verify-aside", location: "/Users/demo/workspace/.pi/skills/verify-aside/SKILL.md", bytes: 166, status: "loaded" as const, manualOnly: false },
    ];
    const collapsed = renderAntigravityTranscriptCard({
      theme,
      skills,
      expanded: false,
      expandHintText: "(ctrl+o to expand)",
      totalBytes: 329,
      formatBytes: (b) => `${b} B`,
    }).render(96);
    assert.equal(collapsed.length, 1);
    assert.equal(
      stripTerminalSequences(collapsed[0]!),
      " • Loaded 2 skills  release-check · verify-aside  (ctrl+o to expand)",
    );
    assert.ok(collapsed[0]!.includes("\x1b[3m") && collapsed[0]!.includes("\x1b[58;2;94;106;122m"));

    const expanded = renderAntigravityTranscriptCard({
      theme,
      skills,
      expanded: true,
      expandHintText: "(ctrl+o to collapse)",
      totalBytes: 329,
      formatBytes: (b) => `${b} B`,
    }).render(84);
    assert.equal(expanded.length, 3);
    assert.ok(stripTerminalSequences(expanded[1]!).startsWith("   └ release-check"));
    assert.ok(stripTerminalSequences(expanded[2]!).startsWith("     verify-aside"));
    for (const row of expanded) {
      assert.ok(visibleWidth(row) <= 84);
    }

    withEnv({ NO_COLOR: "1" }, () => {
      assert.equal(
        formatAntigravitySentUserMention({ rawText: "$verify-aside", name: "verify-aside", manualOnly: false }, theme),
        undefined,
      );
      for (const line of renderAntigravityActiveSkillsBar({ theme, width: 80, mentions })) {
        assert.equal(SGR_RE.test(line), false);
      }
      for (const line of renderAntigravityTranscriptCard({
        theme,
        skills,
        expanded: true,
        expandHintText: "(ctrl+o to collapse)",
        totalBytes: 329,
        formatBytes: (b) => `${b} B`,
      }).render(84)) {
        assert.equal(SGR_RE.test(line), false);
      }
    });
  });

  test("wrapped Razor Strip keeps styled skill mentions atomic and preserves link-ref width across long messages", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    const mdTheme = {
      heading: (t: string) => theme.fg("mdHeading", t),
      link: (t: string) => theme.fg("mdLink", t),
      linkUrl: (t: string) => theme.fg("mdLinkUrl", t),
      code: (t: string) => theme.fg("mdCode", t),
      codeBlock: (t: string) => theme.fg("mdCodeBlock", t),
      codeBlockBorder: (t: string) => theme.fg("mdCodeBlockBorder", t),
      quote: (t: string) => theme.fg("mdQuote", t),
      quoteBorder: (t: string) => theme.fg("mdQuoteBorder", t),
      hr: (t: string) => theme.fg("mdHr", t),
      listBullet: (t: string) => theme.fg("mdListBullet", t),
      bold: (t: string) => theme.bold(t),
      italic: (t: string) => theme.italic(t),
      strikethrough: (t: string) => theme.strikethrough(t),
      underline: (t: string) => theme.underline(t),
    };
    const fmt = (name: string): string =>
      formatAntigravitySentUserMention({ rawText: `$${name}`, name, manualOnly: false }, theme)!;

    // Long CJK message with two mentions wraps at 78 cols without leaking SGR fragments or splitting mentions.
    const longPreFormatted = `先用${fmt("log-analyzer")}分析最近七天的错误日志，找出最常出现的三类问题，再用${fmt("report-gen")}生成一份详细的报告。`;
    const longStrip = formatAntigravityMarkdown(longPreFormatted, { messageType: "user", availableWidth: 78 }, theme);
    const longRows = new Markdown(longStrip, 1, 1, mdTheme).render(80).slice(1, -1);
    assert.equal(longRows.length, 2);
    for (const row of longRows) {
      const plain = stripTerminalSequences(row);
      assert.equal(plain.includes("38;2;"), false, `leaked SGR fragment in row: ${JSON.stringify(plain)}`);
      assert.equal(plain.includes("$"), false, `unexpected sigil in row: ${JSON.stringify(plain)}`);
      assert.equal(visibleWidth(row), 80);
      assert.ok(row.includes("\x1b[48;2;35;41;52m"));
      const bgEnd = row.indexOf("\x1b[49m", 5);
      assert.equal(visibleWidth(stripTerminalSequences(row.slice(0, bgEnd))), 79);
    }
    const joinedLong = longRows.map(stripTerminalSequences).join("");
    assert.ok(joinedLong.includes("log-analyzer") && joinedLong.includes("report-gen"));

    // Reference-style links keep full Razor Strip width on one row without wrapping onto a second line.
    const refPreFormatted = `Use ${fmt("log-analyzer")} to read [docs].\n\n[docs]: https://pi.dev`;
    const refStrip = formatAntigravityMarkdown(refPreFormatted, { messageType: "user", availableWidth: 78 }, theme);
    const refContentRows = new Markdown(refStrip, 1, 1, mdTheme)
      .render(80)
      .filter((row) => stripTerminalSequences(row).trim().length > 0);
    assert.equal(refContentRows.length, 1);
    const refBgEnd = refContentRows[0]!.indexOf("\x1b[49m", 5);
    assert.equal(visibleWidth(stripTerminalSequences(refContentRows[0]!.slice(0, refBgEnd))), 79);
    assert.ok(stripTerminalSequences(refContentRows[0]!).includes("Use log-analyzer to read docs (https://pi.dev)."));

    // Overlong styled mention in a narrow strip splits cleanly on visible characters without leaking CSI fragments.
    const narrowStrip = formatAntigravityMarkdown(
      `Use ${fmt("very-long-antigravity-skill-name")}`,
      { messageType: "user", availableWidth: 24 },
      theme,
    );
    const narrowRows = new Markdown(narrowStrip, 1, 1, mdTheme).render(26).slice(1, -1);
    assert.ok(narrowRows.length >= 2);
    for (const row of narrowRows) {
      const plain = stripTerminalSequences(row);
      assert.equal(plain.includes("38;2;"), false, `leaked CSI in narrow wrap: ${JSON.stringify(plain)}`);
      assert.equal(plain.includes("58;2;"), false, `leaked underline CSI in narrow wrap: ${JSON.stringify(plain)}`);
    }
  });
});
