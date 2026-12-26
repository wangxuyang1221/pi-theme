import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, test } from "vitest";
import { UserMessageComponent, type ExtensionAPI, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { getCapabilities, Markdown, setCapabilities, stripTerminalSequences, visibleWidth, type EditorTheme, type MarkdownTheme, type TUI } from "@earendil-works/pi-tui";

import type { BashMember } from "../../../shared/ui/bash-groups.js";
import { registerTools } from "../../../shared/ui/native-tools.js";
import { ToolRenderCache } from "../../../shared/ui/render-cache.js";
import { getSpeedIcon } from "../../../shared/ui/service-tier.js";
import { bashFailureStatus } from "../../../shared/ui/tool-status.js";
import { withEnv } from "../../../test-support/env.js";
import antigravityUiExtension, { ANTIGRAVITY_THEME_NAME } from "../src/index.js";
import { parseBashOutput, renderAntigravityBashGroup } from "../src/bash-layout.js";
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
import { createAntigravityNestedExtraRenderers, registerAntigravityToolRenderers } from "../src/discovery-tools.js";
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

    editor.setText("abcdef");
    editor.focused = true;
    const focusedLines = editor.render(100);
    assert.ok(focusedLines.some((line) => line.includes("\x1b_pi:c\x07")), "focused editor must preserve Pi cursor APC marker");
    const click = (x: number) => {
      editor.handleMouse({
        type: "click",
        button: "left",
        x,
        y: 1,
        screenX: x,
        screenY: 1,
        width: 100,
        height: focusedLines.length,
        shift: false,
        ctrl: false,
        alt: false,
      });
    };
    // Prompt gutter is " > " (3 columns), so screen x=5 lands on col 2 ("c").
    click(5);
    assert.equal(editor.getCursor().col, 2);
    click(3);
    assert.equal(editor.getCursor().col, 0);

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

    // Wide inspector scrolls the left call list to keep the selected call visible.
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

    // Read separates host continuation notices from source line counts and expanded numbering.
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

    // Preserve a real trailing blank line within a bounded offset/limit slice.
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

describe("antigravity-ui skill UI (Prism Thread menu & Loaded card + A1 mention, bar, and Razor Strip)", () => {
  test("Prism Thread dropdown renders rail, gradient underline, right-aligned scopes, width boundaries, 256color, and NO_COLOR=1", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    const theme256 = themeModule.loadThemeFromPath(THEME_PATH, "256color");
    const view = {
      prefix: "$",
      items: [
        { value: "$release-check", label: "$release-check", description: "[project] · manual Run release checklist and version tagging verification." },
        { value: "$verify-aside", label: "$verify-aside", description: "[project] · (in use) Verify runtime invariants and UI layout." },
        { value: "$animation", label: "$animation", description: "[user] Offline video, motion graphics, and animated film production using code and 3D." },
        { value: "$fallback", label: "$fallback", description: "Untagged custom skill without bracket scope." },
      ],
      selectedIndex: 0,
      maxVisible: 5,
      startIndex: 0,
      endIndex: 4,
    };

    const menu = renderAntigravitySkillDropdown(view, 92, theme);
    assert.ok(menu);
    assert.equal(menu.itemCount, 4);
    assert.equal(menu.lines.length, 5); // 4 items + footer

    const plain = menu.lines.map(stripTerminalSequences);
    assert.ok(plain[0]!.startsWith(" ▎ release-check"));
    assert.ok(!plain[0]!.includes("$release-check"), "dropdown omits repetitive $ prefix");
    assert.ok(plain[0]!.trimEnd().endsWith("manual"), "selected manual row right-aligns manual scope");
    assert.ok(plain[1]!.startsWith("   verify-aside"));
    assert.ok(plain[1]!.trimEnd().endsWith("in use"), "in-use row right-aligns in use scope");
    assert.ok(plain[2]!.trimEnd().endsWith("user"), "user row right-aligns user scope");
    assert.ok(plain[2]!.includes("…"), "long descriptions truncate with ellipsis");
    assert.ok(plain[3]!.trimEnd().endsWith("skill"), "missing bracket scope defaults to skill");
    assert.ok(plain[4]!.startsWith("   1 / 4     ↑↓ move   tab insert   esc close"));

    // Selected manual row uses upright white text + warm Prism Thread gradient underline (no italic).
    assert.ok(menu.lines[0]!.includes("\x1b[38;2;245;247;250m"));
    assert.ok(menu.lines[0]!.includes("\x1b[38;2;102;115;138m"), "separator uses dimmed slate");
    assert.ok(menu.lines[0]!.includes("\x1b[58;2;234;198;88m"), "manual selected name starts with warm gold underline");
    assert.ok(menu.lines[0]!.includes("\x1b[58;2;236;104;84m"), "manual selected name ends with warm coral underline");
    assert.equal(menu.lines[0]!.includes("\x1b[3m"), false, "Prism Thread dropdown name is upright");

    // Selected regular row uses cool Prism Thread gradient underline.
    const regularSelected = renderAntigravitySkillDropdown({ ...view, selectedIndex: 1 }, 92, theme);
    assert.ok(regularSelected);
    assert.ok(regularSelected.lines[1]!.includes("\x1b[58;2;120;196;250m"), "regular selected name starts with cool sky underline");
    assert.ok(regularSelected.lines[1]!.includes("\x1b[58;2;178;142;232m"), "regular selected name ends with cool iris underline");
    assert.ok(stripTerminalSequences(regularSelected.lines[4]!).startsWith("   2 / 4"));

    // Unselected row tones match Prism Thread palette.
    assert.ok(menu.lines[1]!.includes("\x1b[38;2;138;149;165m"));
    assert.ok(menu.lines[1]!.includes("\x1b[38;2;110;122;138m"));
    assert.ok(menu.lines[1]!.includes("\x1b[38;2;79;90;107m"));

    // Scope boundary: 53 cols omits scope column, 54 cols shows it; footer hints adapt at 40/60.
    const menu53 = renderAntigravitySkillDropdown(view, 53, theme);
    assert.ok(menu53);
    assert.equal(stripTerminalSequences(menu53.lines[0]!).trimEnd().endsWith("manual"), false);
    assert.ok(stripTerminalSequences(menu53.lines[4]!).includes("tab insert   esc close"));
    assert.equal(stripTerminalSequences(menu53.lines[4]!).includes("↑↓ move"), false);

    const menu54 = renderAntigravitySkillDropdown(view, 54, theme);
    assert.ok(menu54);
    assert.ok(stripTerminalSequences(menu54.lines[0]!).trimEnd().endsWith("manual"));

    const menu39 = renderAntigravitySkillDropdown(view, 39, theme);
    assert.ok(menu39);
    assert.equal(stripTerminalSequences(menu39.lines[4]!).trim(), "1 / 4");
    // Narrow truncation of a selected Prism Thread name and adjacent description must not leak
    // ANSI fragments or drop foreground color on the ellipsis.
    const narrowSelectedPlain = stripTerminalSequences(menu39.lines[0]!);
    assert.ok(narrowSelectedPlain.startsWith(" ▎ release-che…  Run release checkli…"));
    assert.equal(narrowSelectedPlain.includes("[0m"), false);
    assert.equal(narrowSelectedPlain.includes("[59m"), false);
    assert.equal(menu39.lines[0]!.includes("\x1b[0m"), false, "truncated selected name/desc keeps clean SGR without full reset");

    const menu40 = renderAntigravitySkillDropdown(view, 40, theme);
    assert.ok(menu40);
    assert.ok(stripTerminalSequences(menu40.lines[0]!).startsWith(" ▎ release-che…  Run release checklis…"));
    assert.equal(menu40.lines[0]!.includes("\x1b[0m"), false);

    // Unselected truncated description and truncated custom scope also keep clean foreground without `\x1b[0m`.
    assert.equal(menu.lines[2]!.includes("\x1b[0m"), false);

    for (const width of [20, 36, 53, 54, 60, 92, 120]) {
      const rendered = renderAntigravitySkillDropdown(view, width, theme);
      assert.ok(rendered);
      for (const line of rendered.lines) {
        assert.equal(visibleWidth(line), width, `dropdown row width mismatch at ${width}`);
      }
    }

    // All three skill sigils trigger Prism Thread menu; non-skill prefixes fall back to host rendering.
    for (const prefix of ["$", "＄", "￥"]) {
      assert.ok(renderAntigravitySkillDropdown({ ...view, prefix }, 80, theme));
    }
    assert.equal(renderAntigravitySkillDropdown({ ...view, prefix: "/" }, 92, theme), undefined);
    assert.equal(renderAntigravitySkillDropdown({ ...view, prefix: "@" }, 92, theme), undefined);
    assert.equal(renderAntigravitySkillDropdown(view, 19, theme), undefined);

    // Ordinary descriptions beginning with "manually..." are not misparsed as a `manual` tag,
    // and overly long custom scopes truncate to 8 cells without colliding with descriptions.
    const edgeMenu = renderAntigravitySkillDropdown(
      {
        prefix: "$",
        items: [
          { value: "$audit", label: "$audit", description: "[user] manually review a release" },
          { value: "$custom", label: "$custom", description: "[organization-wide] Check org policy compliance." },
        ],
        selectedIndex: 0,
        maxVisible: 5,
        startIndex: 0,
        endIndex: 2,
      },
      92,
      theme,
    );
    assert.ok(edgeMenu);
    const auditPlain = stripTerminalSequences(edgeMenu.lines[0]!);
    assert.ok(auditPlain.includes("manually review a release"));
    assert.ok(auditPlain.trimEnd().endsWith("user"));
    const customPlain = stripTerminalSequences(edgeMenu.lines[1]!);
    assert.ok(customPlain.trimEnd().endsWith("organiz…"));
    assert.equal(edgeMenu.lines[1]!.includes("\x1b[0m"), false);

    // 256color keeps standard underline `\x1b[4m` while omitting SGR 58;2 truecolor underline codes.
    const menu256 = renderAntigravitySkillDropdown(view, 80, theme256);
    assert.ok(menu256);
    assert.ok(menu256.lines[0]!.includes("\x1b[4m"));
    assert.equal(menu256.lines[0]!.includes("58;2"), false);

    // NO_COLOR=1 preserves Prism Thread layout and copy with zero ANSI SGR.
    withEnv({ NO_COLOR: "1" }, () => {
      const ncMenu = renderAntigravitySkillDropdown(view, 80, theme);
      assert.ok(ncMenu);
      for (const line of ncMenu.lines) {
        assert.equal(SGR_RE.test(line), false, "dropdown leaked SGR under NO_COLOR=1");
        assert.equal(visibleWidth(line), 80);
      }
      assert.ok(ncMenu.lines[0]!.startsWith(" ▎ release-check"));
      assert.ok(ncMenu.lines[0]!.trimEnd().endsWith("manual"));
      assert.ok(ncMenu.lines[1]!.trimEnd().endsWith("in use"));
      assert.ok(ncMenu.lines[4]!.startsWith("   1 / 4     ↑↓ move   tab insert   esc close"));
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

  test("quiet active skills bar, A1 sent user mention, and Prism Thread Loaded card obey layout, 256color, and NO_COLOR=1", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    const theme256 = themeModule.loadThemeFromPath(THEME_PATH, "256color");
    const mentions = [
      { start: 0, end: 14, name: "release-check", manualOnly: true },
      { start: 15, end: 28, name: "verify-aside", manualOnly: false },
    ];

    const barWide = renderAntigravityActiveSkillsBar({ theme, width: 80, mentions });
    assert.equal(barWide.length, 1);
    assert.equal(stripTerminalSequences(barWide[0]!), "   ·  will load   release-check (manual)  ·  verify-aside");
    assert.ok(barWide[0]!.includes("\x1b[38;2;122;106;78m"), "manual entry uses subdued warm tint");
    assert.ok(!barWide[0]!.includes("\x1b[4m"), "quiet bar has no underline");

    // Width boundaries: 23 hidden, 24..47 compact count, 48+ full names.
    assert.deepEqual(renderAntigravityActiveSkillsBar({ theme, width: 23, mentions }), []);
    assert.equal(
      stripTerminalSequences(renderAntigravityActiveSkillsBar({ theme, width: 24, mentions })[0]!),
      "   ·  will load   2 ski…",
    );
    assert.equal(
      stripTerminalSequences(renderAntigravityActiveSkillsBar({ theme, width: 47, mentions })[0]!),
      "   ·  will load   2 skills",
    );
    assert.ok(
      stripTerminalSequences(renderAntigravityActiveSkillsBar({ theme, width: 48, mentions })[0]!)
        .startsWith("   ·  will load   release-check"),
    );

    // Sent user mention stays A1: strips `$`, wraps in backticks for LaTeX safety, and restores userMessageText.
    const sent = formatAntigravitySentUserMention(
      { rawText: "$verify-aside", name: "verify-aside", manualOnly: false },
      theme,
    );
    assert.ok(sent && sent.startsWith("`") && sent.endsWith(theme.getFgAnsi("userMessageText")));
    assert.equal(stripTerminalSequences(sent.replace(/`/g, "")), "verify-aside");
    assert.ok(sent.includes("\x1b[3m") && sent.includes("\x1b[58;2;118;132;152m"));

    // Prism Thread `• Loaded N skill(s)` transcript card: upright gradient-underlined names & 6-cell byte meters.
    const skills = [
      { name: "release-check", location: "/Users/demo/workspace/.pi/skills/release-check/SKILL.md", bytes: 480, status: "loaded" as const, manualOnly: true },
      { name: "verify-aside", location: "/Users/demo/workspace/.pi/skills/verify-aside/SKILL.md", bytes: 160, status: "omitted" as const, manualOnly: false },
      { name: "broken-skill", location: "/Users/demo/workspace/.pi/skills/broken-skill/SKILL.md", bytes: 0, status: "unreadable" as const, manualOnly: false },
    ];
    const collapsed = renderAntigravityTranscriptCard({
      theme,
      skills,
      expanded: false,
      expandHintText: "(ctrl+o to expand)",
      totalBytes: 640,
      formatBytes: (b) => `${b} B`,
    }).render(110);
    assert.equal(collapsed.length, 1);
    assert.equal(
      stripTerminalSequences(collapsed[0]!),
      " • Loaded 3 skills  release-check · verify-aside · broken-skill  (ctrl+o to expand)",
    );
    assert.equal(collapsed[0]!.includes("\x1b[3m"), false, "Prism Thread card names are upright");
    assert.ok(collapsed[0]!.includes("\x1b[38;2;219;230;248m"), "card names use ice white");
    assert.ok(collapsed[0]!.includes("\x1b[58;2;234;198;88m"), "manual card name uses warm gradient underline");
    assert.ok(collapsed[0]!.includes("\x1b[58;2;120;196;250m"), "regular card name uses cool gradient underline");

    const expanded = renderAntigravityTranscriptCard({
      theme,
      skills,
      expanded: true,
      expandHintText: "(ctrl+o to collapse)",
      totalBytes: 640,
      formatBytes: (b) => `${b} B`,
    }).render(100);
    assert.equal(expanded.length, 4);
    const expPlain = expanded.map(stripTerminalSequences);
    assert.ok(expPlain[1]!.startsWith("   ├ release-check  ━━━━━━  480 B"));
    assert.ok(expPlain[2]!.startsWith("   ├ verify-aside   ━━━━━━  ⚠ 160 B"));
    assert.ok(expPlain[3]!.startsWith("   └ broken-skill   ━━━━━━  ✕ unreadable"));
    // Unreadable row has 0 filled cells (all 6 cells rendered with subtle track `#2c333e`).
    assert.equal((expanded[3]!.match(/\x1b\[38;2;44;51;62m━/g) ?? []).length, 6);
    // Largest loaded skill has 6 filled cells (0 track cells).
    assert.equal((expanded[1]!.match(/\x1b\[38;2;44;51;62m━/g) ?? []).length, 0);
    // Mid-size skill (160 / 480 = 2/6) has 2 filled cells and 4 track cells.
    assert.equal((expanded[2]!.match(/\x1b\[38;2;44;51;62m━/g) ?? []).length, 4);
    for (const row of expanded) {
      assert.ok(visibleWidth(row) <= 100);
    }

    // Expanded card with an overlong skill name (> 28 cols) truncates cleanly without splitting CSI codes.
    const overlongExpanded = renderAntigravityTranscriptCard({
      theme,
      skills: [
        {
          name: "very-long-antigravity-skill-name-exceeding-column-limit",
          location: "/Users/demo/workspace/.pi/skills/long/SKILL.md",
          bytes: 320,
          status: "loaded" as const,
          manualOnly: false,
        },
      ],
      expanded: true,
      expandHintText: "(ctrl+o to collapse)",
      totalBytes: 320,
      formatBytes: (b) => `${b} B`,
    }).render(96);
    assert.equal(overlongExpanded.length, 2);
    const overlongPlain = stripTerminalSequences(overlongExpanded[1]!);
    assert.ok(overlongPlain.startsWith("   └ very-long-antigravity-skill…  ━━━━━━  320 B"));
    assert.equal(overlongPlain.includes("[0m"), false);
    assert.equal(overlongPlain.includes("[59m"), false);
    assert.equal(overlongExpanded[1]!.includes("\x1b[0m"), false);

    // Narrow 40-col expanded card with mixed loaded/unreadable skills truncates the long name first
    // so the 6-cell byte meter and status column remain intact across truecolor, 256color, and NO_COLOR.
    const narrowMixedSkills = [
      {
        name: "verify-pi-antigravity-ui",
        location: "/Users/demo/workspace/.pi/skills/verify-pi-antigravity-ui/SKILL.md",
        bytes: 480,
        status: "loaded" as const,
        manualOnly: false,
      },
      {
        name: "broken",
        location: "/Users/demo/workspace/.pi/skills/broken/SKILL.md",
        bytes: 0,
        status: "unreadable" as const,
        manualOnly: false,
      },
    ];
    for (const activeTheme of [theme, theme256]) {
      const narrowMixed = renderAntigravityTranscriptCard({
        theme: activeTheme,
        skills: narrowMixedSkills,
        expanded: true,
        expandHintText: "(ctrl+o to collapse)",
        totalBytes: 480,
        formatBytes: (b) => `${b} B`,
      }).render(40);
      assert.equal(narrowMixed.length, 3);
      assert.equal(stripTerminalSequences(narrowMixed[1]!), "   ├ verify-pi-an…  ━━━━━━  480 B");
      assert.equal(stripTerminalSequences(narrowMixed[2]!), "   └ broken         ━━━━━━  ✕ unreadable");
      for (const row of narrowMixed) {
        assert.ok(visibleWidth(row) <= 40);
      }
      assert.equal(narrowMixed[1]!.includes("\x1b[0m"), false);
      assert.equal(narrowMixed[2]!.includes("\x1b[0m"), false);
    }
    withEnv({ NO_COLOR: "1" }, () => {
      const narrowMixedNc = renderAntigravityTranscriptCard({
        theme,
        skills: narrowMixedSkills,
        expanded: true,
        expandHintText: "(ctrl+o to collapse)",
        totalBytes: 480,
        formatBytes: (b) => `${b} B`,
      }).render(40);
      assert.equal(narrowMixedNc[1], "   ├ verify-pi-an…  ━━━━━━  480 B");
      assert.equal(narrowMixedNc[2], "   └ broken         ──────  ✕ unreadable");
      for (const row of narrowMixedNc) {
        assert.equal(SGR_RE.test(row), false);
        assert.ok(visibleWidth(row) <= 40);
      }
    });

    // 256color omits SGR 58;2 on the card while retaining standard underline `\x1b[4m`.
    const card256 = renderAntigravityTranscriptCard({
      theme: theme256,
      skills,
      expanded: false,
      expandHintText: "(ctrl+o to expand)",
      totalBytes: 640,
      formatBytes: (b) => `${b} B`,
    }).render(110);
    assert.ok(card256[0]!.includes("\x1b[4m"));
    assert.equal(card256[0]!.includes("58;2"), false);

    // NO_COLOR=1 keeps Prism Thread layout and distinguishes filled/unfilled meter cells with `━`/`─`.
    withEnv({ NO_COLOR: "1" }, () => {
      assert.equal(
        formatAntigravitySentUserMention({ rawText: "$verify-aside", name: "verify-aside", manualOnly: false }, theme),
        undefined,
      );
      const ncBar = renderAntigravityActiveSkillsBar({ theme, width: 80, mentions });
      assert.equal(ncBar[0], "   ·  will load   release-check (manual)  ·  verify-aside");
      assert.equal(SGR_RE.test(ncBar[0]!), false);

      const ncCard = renderAntigravityTranscriptCard({
        theme,
        skills,
        expanded: true,
        expandHintText: "(ctrl+o to collapse)",
        totalBytes: 640,
        formatBytes: (b) => `${b} B`,
      }).render(100);
      for (const line of ncCard) {
        assert.equal(SGR_RE.test(line), false);
      }
      assert.ok(ncCard[1]!.startsWith("   ├ release-check  ━━━━━━  480 B"));
      assert.ok(ncCard[2]!.startsWith("   ├ verify-aside   ━━────  ⚠ 160 B"));
      assert.ok(ncCard[3]!.startsWith("   └ broken-skill   ──────  ✕ unreadable"));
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

  test("Razor Strip matches Pi 1.11 link resolution, showLinkUrls, and ultra-narrow link wrapping without dropping rails or OSC 8", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    themeModule.setThemeInstance(theme);
    const dir = mkdtempSync(join(tmpdir(), "ag-links-"));
    try {
      const designFile = join(dir, "design.md");
      writeFileSync(designFile, "# design\n", "utf8");
      const designUrl = pathToFileURL(designFile).href;

      const buildHostMdTheme = (showLinkUrls: boolean): MarkdownTheme => ({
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
        resolveLink: (href: string) => {
          if (/^(https?|mailto|file):/i.test(href)) return href;
          const stripped = href.replace(/(:\d+(:\d+)?|#L\d+(-L?\d+)?)$/, "");
          if (stripped === "design.md") return designUrl;
          return undefined;
        },
        showLinkUrls,
      });

      let showLinkUrls = false;
      const transformer = createAntigravityMarkdownTransformer(
        () => theme,
        () => ({ cwd: dir, showLinkUrls }),
      );

      const prevCaps = getCapabilities();
      try {
      // 1) 20 cols, hyperlinks on, local existing file, showLinkUrls=false: stays one intact clickable row.
      withEnv({ NO_COLOR: undefined }, () => {
        setCapabilities({ ...prevCaps, hyperlinks: true });
        showLinkUrls = false;
        const msg = new UserMessageComponent("See [doc](design.md) now", buildHostMdTheme(false), 0, [transformer]);
        const rows = msg.render(20).filter((line) => stripTerminalSequences(line).trim().length > 0);
        assert.equal(rows.length, 1);
        assert.equal(visibleWidth(rows[0]!), 20);
        assert.equal(stripTerminalSequences(rows[0]!).trimEnd(), "▎ > See doc now");
        assert.ok(rows[0]!.includes(`\x1b]8;;${designUrl}\x1b\\`));

        // Line/column suffixes (`design.md:12:4` and `design.md#L10-L20`) also resolve as clickable local files.
        const withSuffix = new UserMessageComponent("See [doc](design.md:12:4) ok", buildHostMdTheme(false), 0, [transformer]);
        const suffixRows = withSuffix.render(20).filter((line) => stripTerminalSequences(line).trim().length > 0);
        assert.equal(suffixRows.length, 1);
        assert.ok(suffixRows[0]!.includes(`\x1b]8;;${designUrl}\x1b\\`));

        // 2) 35 cols, showLinkUrls=true: keeps URL, OSC 8, and continuous left rail on every line.
        showLinkUrls = true;
        const wide = new UserMessageComponent("See [doc](https://pi.dev) and more text", buildHostMdTheme(true), 0, [transformer]);
        const wideRows = wide.render(35).filter((line) => stripTerminalSequences(line).trim().length > 0);
        assert.ok(wideRows.length >= 2);
        for (const row of wideRows) {
          assert.equal(visibleWidth(row), 35);
          assert.ok(stripTerminalSequences(row).startsWith("▎"), `missing rail: ${JSON.stringify(stripTerminalSequences(row))}`);
        }
        const wideJoined = wideRows.map(stripTerminalSequences).join("\n");
        assert.ok(wideJoined.includes("doc (https://pi.dev)"));
        assert.ok(wideJoined.includes("more text"));
        assert.ok(wideRows.some((row) => row.includes("\x1b]8;;https://pi.dev\x1b\\")));

        // 3) 20 cols, showLinkUrls=true (overlong link target): safe wrap, width<=20, OSC 8 intact, EVERY line keeps rail.
        const ultra = new UserMessageComponent("See [doc](https://pi.dev) now", buildHostMdTheme(true), 0, [transformer]);
        const ultraRows = ultra.render(20).filter((line) => stripTerminalSequences(line).trim().length > 0);
        assert.ok(ultraRows.length >= 2);
        for (const row of ultraRows) {
          assert.ok(visibleWidth(row) <= 20, `overflow: ${visibleWidth(row)}`);
          assert.ok(stripTerminalSequences(row).startsWith("▎"), `dropped rail on continuation: ${JSON.stringify(stripTerminalSequences(row))}`);
          assert.ok(row.includes("\x1b[48;2;35;41;52m"), "missing strip surface bg");
        }
        const ultraPlain = ultraRows.map((r) => stripTerminalSequences(r).replace(/^▎\s*(?:>\s*)?/, "").trim()).join(" ");
        assert.ok(ultraPlain.includes("See"));
        assert.ok(ultraPlain.includes("doc"));
        assert.ok(ultraPlain.includes("(https://pi.dev)"));
        assert.ok(ultraPlain.includes("now"));
        assert.ok(ultraRows.some((row) => row.includes("\x1b]8;;https://pi.dev\x1b\\")));

        // Bold-wrapped link and code-span-with-brackets link at 20 cols (outputPad=1) keep OSC 8, clean styling, and rails.
        for (const [sample, expectedWords] of [
          ["Try long **[doc](design.md)** end here", ["Try", "long", "doc", "(design.md)", "end", "here"]],
          ["Try long [doc `[x]`](design.md) end here", ["Try", "long", "doc", "[x]", "(design.md)", "end", "here"]],
        ] as const) {
          const comp = new UserMessageComponent(sample, buildHostMdTheme(true), 1, [transformer]);
          const rows = comp.render(20).filter((line) => stripTerminalSequences(line).trim().length > 0);
          assert.ok(rows.length >= 2, `expected wrapped rows for ${sample}`);
          for (let idx = 0; idx < rows.length; idx++) {
            const row = rows[idx]!;
            const plain = stripTerminalSequences(row);
            assert.equal(visibleWidth(row), 20, `unexpected width for ${sample}: ${JSON.stringify(plain)}`);
            assert.ok(plain.startsWith(idx === 0 ? " ▎ > " : " ▎   "), `missing rail for ${sample} row ${idx}: ${JSON.stringify(plain)}`);
            assert.equal(plain.includes("38;2;"), false, `leaked SGR in ${sample}: ${JSON.stringify(plain)}`);
            assert.ok(row.includes("\x1b[48;2;35;41;52m"), `missing strip bg in ${sample} row ${idx}`);
          }
          const joined = rows.map((r) => stripTerminalSequences(r).slice(5).trim()).join(" ");
          for (const word of expectedWords) {
            assert.ok(joined.includes(word), `missing ${word} in ${JSON.stringify(joined)}`);
          }
          assert.equal(joined.includes("]("), false, `raw markdown link leaked in ${JSON.stringify(joined)}`);
          assert.ok(rows.some((r) => r.includes(`\x1b]8;;${designUrl}\x1b\\`)), `missing OSC 8 target for ${sample}`);
        }

        // GFM `www.` autolinks at 35 and 20 cols preserve full `http://www.example.com` OSC 8 target and rails.
        for (const width of [35, 20] as const) {
          const wwwComp = new UserMessageComponent("See www.example.com now", buildHostMdTheme(true), 1, [transformer]);
          const wwwRows = wwwComp.render(width).filter((line) => stripTerminalSequences(line).trim().length > 0);
          assert.ok(wwwRows.length >= 2, `expected wrapped rows for www autolink at width=${width}`);
          for (let idx = 0; idx < wwwRows.length; idx++) {
            const row = wwwRows[idx]!;
            const plain = stripTerminalSequences(row);
            assert.equal(visibleWidth(row), width);
            assert.ok(plain.startsWith(idx === 0 ? " ▎ > " : " ▎   "), `missing rail at width=${width} row ${idx}: ${JSON.stringify(plain)}`);
            assert.ok(row.includes("\x1b[48;2;35;41;52m"));
          }
          assert.ok(
            wwwRows.some((r) => r.includes("\x1b]8;;http://www.example.com\x1b\\")),
            `expected intact http://www.example.com OSC 8 target at width=${width}`,
          );
          assert.equal(
            wwwRows.some((r) => /\x1b\]8;;http:\/\/www\.exampl\x1b\\/.test(r)),
            false,
            `OSC 8 target was truncated at width=${width}`,
          );
        }

        // Reference-style link, missing local file, invalid scheme, and CJK link at 20 cols keep rails and full text.
        for (const sample of [
          "See [doc][r] now\n\n[r]: https://pi.dev",
          "See [missing](no-such-file.md) now",
          "See [bad](ftp://example.com/file) now",
          "看 [中文文档链接标题](design.md) 吧",
        ]) {
          const comp = new UserMessageComponent(sample, buildHostMdTheme(true), 0, [transformer]);
          const rows = comp.render(20).filter((line) => stripTerminalSequences(line).trim().length > 0);
          assert.ok(rows.length >= 1);
          for (const row of rows) {
            assert.ok(visibleWidth(row) <= 20);
            assert.ok(stripTerminalSequences(row).startsWith("▎"), `dropped rail for ${sample}: ${JSON.stringify(stripTerminalSequences(row))}`);
          }
        }
      });

      // 4) 20 cols with hyperlinks disabled wraps safely with rails and complete text.
      withEnv({ NO_COLOR: undefined }, () => {
        setCapabilities({ ...prevCaps, hyperlinks: false });
        showLinkUrls = false;
        const noHyp = new UserMessageComponent("See [doc](https://pi.dev) now", buildHostMdTheme(false), 0, [transformer]);
        const rows = noHyp.render(20).filter((line) => stripTerminalSequences(line).trim().length > 0);
        assert.ok(rows.length >= 2);
        for (const row of rows) {
          assert.ok(visibleWidth(row) <= 20);
          assert.ok(stripTerminalSequences(row).startsWith("▎"), `dropped rail without hyperlinks: ${JSON.stringify(stripTerminalSequences(row))}`);
        }
        const plain = rows.map((r) => stripTerminalSequences(r).replace(/^▎\s*(?:>\s*)?/, "").trim()).join(" ");
        assert.ok(plain.includes("doc") && plain.includes("(https://pi.dev)") && plain.includes("now"));
      });

      // 5) NO_COLOR=1 emits zero transformer SGR and preserves full link text.
      withEnv({ NO_COLOR: "1" }, () => {
        setCapabilities({ ...prevCaps, hyperlinks: false });
        const plainMd = transformer("See [doc](design.md) now", { messageType: "user", availableWidth: 20 });
        assert.equal(SGR_RE.test(plainMd), false);
        assert.ok(plainMd.includes("[doc](design.md)"));
      });
      } finally {
        setCapabilities(prevCaps);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parseBashOutput strips Pi save-error and last-line-partial footers and writeHeading error fits narrow width", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    const linesFooter = parseBashOutput(
      "ok\n\n[Showing lines 4-6 of 6. Could not save the full output: EACCES: denied]\n\nCommand exited with code 7",
    );
    assert.deepEqual(linesFooter.lines, ["ok"]);
    assert.equal(linesFooter.exitCode, 7);
    assert.equal(linesFooter.fullOutputError, "EACCES: denied");

    const partialFooter = parseBashOutput(
      "chunk\n\n[Showing last 50.0KB of line 1 (line is 80.0KB). Could not save the full output: ENOSPC]\n\nCommand exited with code 2",
    );
    assert.deepEqual(partialFooter.lines, ["chunk"]);
    assert.equal(partialFooter.exitCode, 2);
    assert.equal(partialFooter.fullOutputError, "ENOSPC");

    const narrowErrHeading = antigravityTools.writeHeading(
      { status: "error", failureStatus: "failed" },
      "very/long/nested/path/to/some-file-name.ts",
      theme,
      24,
      true,
    );
    assert.ok(visibleWidth(narrowErrHeading) <= 24, `expected <= 24, got ${visibleWidth(narrowErrHeading)}`);

    const extendedDiag = "Command timed out after 1 seconds. The shell exited with code 7 after 0.05 seconds, but background processes it started kept writing output until the timeout.";
    const extendedRaw = `child output\n\n[Showing lines 1-2 of 10. Full output: /tmp/bg-timeout.log]\n\n${extendedDiag}`;
    const parsedExtended = parseBashOutput(extendedRaw);
    assert.equal(parsedExtended.fullOutputPath, "/tmp/bg-timeout.log");
    assert.ok(parsedExtended.lines.includes(extendedDiag), `expected extended diagnostic in lines: ${JSON.stringify(parsedExtended.lines)}`);
    assert.equal(bashFailureStatus([{ type: "text", text: extendedRaw }]), "timed_out");

    const cache = new ToolRenderCache();
    const member: BashMember = {
      id: "bash-ext-timeout",
      cache: cache.scope(),
      group: { members: [] },
      command: "(sleep 2; echo late) & exit 7",
      commandRevision: 1,
      outputRevision: 1,
      status: "failed",
      content: [{ type: "text", text: extendedRaw }],
    };
    member.group.members.push(member);
    const expandedPlain = renderAntigravityBashGroup(member.group, true, theme, 120, "ctrl+o")
      .map(stripTerminalSequences)
      .join("\n");
    assert.ok(expandedPlain.includes("Timed out"), expandedPlain);
    assert.ok(expandedPlain.includes("exited with code 7"), expandedPlain);
    assert.ok(expandedPlain.replace(/\n\s*│ /g, " ").includes("background processes it started kept writing output"), expandedPlain);
    assert.ok(expandedPlain.includes("full output: /tmp/bg-timeout.log"), expandedPlain);

    // Truncated Bash output whose kept tail is all blank lines still surfaces full-output path / save-error once.
    for (const [blankTailRaw, expectedNotice] of [
      ["\n\n\n\n[Showing lines 2001-4000 of 4000. Full output: /tmp/blank-tail.log]", "full output: /tmp/blank-tail.log"],
      ["\n\n\n\n[Showing lines 2001-4000 of 4000. Could not save the full output: EACCES]", "full output could not be saved: EACCES"],
    ] as const) {
      const blankMember: BashMember = {
        id: `bash-blank-${expectedNotice.slice(0, 12)}`,
        cache: cache.scope(),
        group: { members: [] },
        command: "printf 'header\\n'; yes '' | head -n 4000",
        commandRevision: 1,
        outputRevision: 1,
        status: "completed",
        content: [{ type: "text", text: blankTailRaw }],
      };
      blankMember.group.members.push(blankMember);
      for (const expanded of [false, true]) {
        const plain = renderAntigravityBashGroup(blankMember.group, expanded, theme, 120, "ctrl+o")
          .map(stripTerminalSequences)
          .join("\n");
        assert.equal(plain.split(expectedNotice).length - 1, 1, `expanded=${expanded}: ${plain}`);
        assert.equal(plain.includes("(no output)"), false, `expanded=${expanded}: ${plain}`);
      }
    }

    // Direct (collapsed & expanded) and nested PowerShell renderers keep parsed full-output path and save-error notices.
    let psRenderer: ReturnType<Parameters<ExtensionAPI["registerToolRenderer"]>[0]> | undefined;
    registerAntigravityToolRenderers(
      {
        registerToolRenderer(fn: Parameters<ExtensionAPI["registerToolRenderer"]>[0]) {
          psRenderer = fn("powershell", () => undefined);
        },
      } as unknown as ExtensionAPI,
      () => undefined,
    );
    assert.ok(psRenderer?.renderResult);
    const nestedPs = createAntigravityNestedExtraRenderers().get("powershell");
    assert.ok(nestedPs);

    for (const [raw, expectedNotice] of [
      [
        "tail\n\n[Showing last 50.0KB of line 1 (line is 80.0KB). Full output: /tmp/ps-big.log]",
        "full output: /tmp/ps-big.log",
      ],
      [
        "tail\n\n[Showing lines 4-6 of 6. Could not save the full output: ENOSPC]",
        "full output could not be saved: ENOSPC",
      ],
    ] as const) {
      for (const expanded of [false, true]) {
        const comp = psRenderer.renderResult(
          { content: [{ type: "text", text: raw }], details: {} },
          { expanded, isPartial: false },
          theme,
          { state: {}, isError: false, executionStarted: true, outputPad: 0 } as never,
        );
        const directPlain = comp.render(100).map(stripTerminalSequences).join("\n");
        assert.ok(directPlain.includes("tail"), directPlain);
        assert.ok(directPlain.includes(expectedNotice), `direct expanded=${expanded}: ${directPlain}`);
      }
      const nestedPlain = nestedPs
        .render(
          { id: "ps-1", parentId: "p", name: "powershell", args: { command: "Get-Content big" }, argsComplete: true, status: "ok", depth: 0, revision: 1, model: false },
          { result: { content: [{ type: "text", text: raw }], details: {} }, complete: true, bytes: raw.length, revision: 1 },
          theme,
          100,
          "ctrl+o",
        )
        .map(stripTerminalSequences)
        .join("\n");
      assert.ok(nestedPlain.includes("tail"), nestedPlain);
      assert.ok(nestedPlain.includes(expectedNotice), `nested: ${nestedPlain}`);
    }
  });
});
