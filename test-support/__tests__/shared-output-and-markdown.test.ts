import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "vitest";
import {
  getMarkdownTheme,
  initTheme,
  ToolExecutionComponent,
  type ExtensionAPI,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Markdown, stripTerminalSequences, visibleWidth, type TUI } from "@earendil-works/pi-tui";

import { formatCodexMarkdown } from "../../extensions/codex-ui/src/markdown.js";
import { registerCodexGenericToolRenderers } from "../../extensions/codex-ui/src/tools.js";
import { formatMarkdown as formatClaudeMarkdown } from "../../extensions/claude-code-ui/src/markdown.js";
import { registerClaudeGenericToolRenderer } from "../../extensions/claude-code-ui/src/claude-tools.js";
import { formatAntigravityMarkdown } from "../../extensions/antigravity-ui/src/markdown.js";
import { registerAntigravityToolRenderers } from "../../extensions/antigravity-ui/src/discovery-tools.js";

const themeModule = await import(
  pathToFileURL(resolve("node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js")).href
) as { loadThemeFromPath: (path: string, mode?: "truecolor" | "256color") => Theme; setThemeInstance: (t: Theme) => void };

function loadTheme(relativePath: string): Theme {
  return themeModule.loadThemeFromPath(resolve(relativePath), "truecolor");
}

function captureToolResolver(register: (pi: ExtensionAPI) => void) {
  let resolver: ((toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined) | undefined;
  const pi = {
    registerToolRenderer(fn: (toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined) {
      resolver = fn;
    },
  } as unknown as ExtensionAPI;
  register(pi);
  assert.ok(resolver, "expected tool renderer registration");
  return resolver;
}

function renderMarkdownPlain(markdown: string, width = 60): string[] {
  initTheme("dark", false);
  const component = new Markdown(markdown, 0, 0, getMarkdownTheme());
  return component.render(width).map((line) => stripTerminalSequences(line).trimEnd());
}

test("all three UI plugins preserve CommonMark link definitions, tables, and indented blocks when rendered by real pi-tui Markdown", () => {
  const plugins = [
    { name: "codex-ui", format: formatCodexMarkdown, userMarker: "›", rawUserMarker: "›", assistantMarker: "•" },
    { name: "claude-code-ui", format: formatClaudeMarkdown, userMarker: "❯", rawUserMarker: "❯", assistantMarker: "●" },
    { name: "antigravity-ui", format: formatAntigravityMarkdown, userMarker: ">", rawUserMarker: "**>**", assistantMarker: "✦" },
  ] as const;

  for (const plugin of plugins) {
    // Link reference definitions must stay resolved rather than degrading to literal text.
    for (const [role, sample] of [
      ["assistant", "[docs]: https://pi.dev\n\nSee [docs]."],
      ["user", "  \n[docs]: https://pi.dev\n\nSee [docs]."],
      ["assistant", "[a\\]b]: /docs\n\nSee [a\\]b]."],
    ] as const) {
      const formatted = plugin.format(sample, { messageType: role });
      const rendered = renderMarkdownPlain(formatted).join("\n");
      assert.ok(
        !rendered.includes("[docs]: https://pi.dev") && !rendered.includes("[a\\]b]: /docs"),
        `${plugin.name} (${role}) degraded link reference definition into literal text:\n${rendered}`,
      );
    }

    // Headerless-pipe table must keep the user marker on its own line above the table border, not inside cell 1.
    const tableLines = renderMarkdownPlain(plugin.format("a | b\n--- | ---\n1 | 2", { messageType: "user" }));
    const borderRow = tableLines.findIndex((line) => line.startsWith("┌"));
    const markerRow = tableLines.findIndex((line) => line.trim() === plugin.userMarker);
    assert.ok(borderRow > 0, `${plugin.name}: expected rendered table border:\n${tableLines.join("\n")}`);
    assert.ok(markerRow >= 0 && markerRow < borderRow, `${plugin.name}: expected ${plugin.userMarker} above table:\n${tableLines.join("\n")}`);
    assert.ok(
      !tableLines.some((line) => line.includes(`${plugin.userMarker} a`)),
      `${plugin.name}: marker leaked into first table header cell:\n${tableLines.join("\n")}`,
    );

    // Space + tab indented code block (4 cols in Pi) and thematic break keep block structure.
    const indented = plugin.format(" \techo ok", { messageType: "user" });
    assert.ok(indented.startsWith(`${plugin.rawUserMarker}\n\n`), `${plugin.name}: expected separate line for space+tab code`);
    const hr = plugin.format("---", { messageType: "user" });
    assert.ok(hr.startsWith(`${plugin.rawUserMarker}\n\n`), `${plugin.name}: expected separate line for thematic break`);
  }

  // Themed Razor Strip path for antigravity-ui must preserve wrapped link definitions, tables, and indented blocks too.
  const agTheme = loadTheme("extensions/antigravity-ui/themes/antigravity-pi.json");
  const themedRef = renderMarkdownPlain(
    formatAntigravityMarkdown("[docs]:\n  https://pi.dev\n\nSee [docs].", { messageType: "user", availableWidth: 58 }, agTheme),
  ).join("\n");
  assert.ok(!themedRef.includes("[docs]:") && themedRef.includes("▎ > See docs"));
  const themedTable = renderMarkdownPlain(
    formatAntigravityMarkdown("a | b\n--- | ---\n1 | 2", { messageType: "user", availableWidth: 58 }, agTheme),
  );
  const themedBorder = themedTable.findIndex((line) => line.startsWith("┌"));
  const themedMarker = themedTable.findIndex((line) => line.trim() === "▎ >");
  assert.ok(themedBorder > 0 && themedMarker >= 0 && themedMarker < themedBorder);
  const themedIndented = renderMarkdownPlain(
    formatAntigravityMarkdown("    a\n    b", { messageType: "user", availableWidth: 58 }, agTheme),
  ).map((line) => line.trim());
  const aRow = themedIndented.indexOf("a");
  assert.ok(aRow >= 0 && themedIndented[aRow + 1] === "b");
});

test("all three UI plugins parse explore outputs without filename regex guesses and never truncate expanded errors or long lines", () => {
  const plugins = [
    {
      name: "codex-ui",
      theme: loadTheme("extensions/codex-ui/themes/codex-pi.json"),
      resolver: captureToolResolver((pi) => registerCodexGenericToolRenderers(pi, () => undefined)),
      matchOne: /\b1 match\b/,
      linesFour: /\b4 lines\b/,
      emptySentinel: "No matches found",
    },
    {
      name: "claude-code-ui",
      theme: loadTheme("extensions/claude-code-ui/themes/claude-code.json"),
      resolver: captureToolResolver((pi) => registerClaudeGenericToolRenderer(pi, () => undefined)),
      matchOne: /\bFound 1 match\b/,
      linesFour: /\bFound 4 lines\b/,
      emptySentinel: "No matches found",
    },
    {
      name: "antigravity-ui",
      theme: loadTheme("extensions/antigravity-ui/themes/antigravity-pi.json"),
      resolver: captureToolResolver((pi) => registerAntigravityToolRenderers(pi, () => undefined)),
      matchOne: /\b1 match\b/,
      linesFour: /\b4 lines\b/,
      emptySentinel: "No matches found",
    },
  ] as const;

  for (const plugin of plugins) {
    const grep = plugin.resolver("grep", () => undefined);
    assert.ok(grep?.renderCall && grep.renderResult, `${plugin.name}: missing grep renderer`);

    // Hyphenated numeric segment inside a filename must still count as 1 match when context is not set.
    const hyphenFile = grep.renderResult(
      { content: [{ type: "text", text: "chapter-1- notes.md:7: target" }], details: {} },
      { expanded: false, isPartial: false },
      plugin.theme,
      { state: {}, cwd: "/repo", isError: false, outputPad: 0, args: { pattern: "target" } } as never,
    ).render(80).map(stripTerminalSequences).join("\n");
    assert.match(hyphenFile, plugin.matchOne, `${plugin.name}: hyphenated filename miscounted:\n${hyphenFile}`);

    // With explicit context > 0, count non-empty non-separator lines rather than regex-guessing matches.
    const withCtx = grep.renderResult(
      {
        content: [{ type: "text", text: "src/a.ts-1- before\nsrc/a.ts:2: hit\nsrc/a.ts-3- after\n--\nsrc/b.ts:9: hit2" }],
        details: {},
      },
      { expanded: false, isPartial: false },
      plugin.theme,
      { state: {}, cwd: "/repo", isError: false, outputPad: 0, args: { pattern: "hit", context: 1 } } as never,
    ).render(80).map(stripTerminalSequences).join("\n");
    assert.match(withCtx, plugin.linesFour, `${plugin.name}: context output miscounted:\n${withCtx}`);

    // Empty details object `{}` still preserves empty host sentinel.
    const emptyRes = grep.renderResult(
      { content: [{ type: "text", text: plugin.emptySentinel }], details: {} },
      { expanded: false, isPartial: false },
      plugin.theme,
      { state: {}, cwd: "/repo", isError: false, outputPad: 0, args: { pattern: "missing" } } as never,
    ).render(80).map(stripTerminalSequences).join("\n");
    assert.ok(emptyRes.includes(plugin.emptySentinel), `${plugin.name}: empty sentinel lost:\n${emptyRes}`);

    // Expanded view must wrap long lines without ellipsis truncation and preserve multiline errors.
    const longMarker = "LONG-TAIL-MARKER-END";
    const longLine = `src/very/long/path/${"segment/".repeat(12)}file.ts:42: ${longMarker}`;
    const expandedLong = grep.renderResult(
      { content: [{ type: "text", text: longLine }], details: {} },
      { expanded: true, isPartial: false },
      plugin.theme,
      { state: {}, cwd: "/repo", isError: false, outputPad: 0, args: { pattern: longMarker } } as never,
    ).render(50).map(stripTerminalSequences).join("\n");
    assert.ok(expandedLong.includes(longMarker), `${plugin.name}: expanded long line truncated:\n${expandedLong}`);
    assert.ok(!expandedLong.includes("…"), `${plugin.name}: unexpected ellipsis in expanded long line:\n${expandedLong}`);

    const expandedErr = grep.renderResult(
      { content: [{ type: "text", text: "Error line one\nError line two detail" }], details: {} },
      { expanded: true, isPartial: false },
      plugin.theme,
      { state: {}, cwd: "/repo", isError: true, outputPad: 0, args: { pattern: "bad" } } as never,
    ).render(80).map(stripTerminalSequences).join("\n");
    assert.ok(
      expandedErr.includes("Error line one") && expandedErr.includes("Error line two detail"),
      `${plugin.name}: expanded multiline error dropped line 2:\n${expandedErr}`,
    );

    // Narrow expanded CJK line with host default outputPad=1 must drop indent instead of truncating to blank + ellipsis.
    const narrowCjk = grep.renderResult(
      { content: [{ type: "text", text: "src:1: 中文" }], details: {} },
      { expanded: true, isPartial: false },
      plugin.theme,
      { state: {}, cwd: "/repo", isError: false, outputPad: 1, args: { pattern: "中文" } } as never,
    ).render(7).map(stripTerminalSequences).join("\n");
    assert.ok(narrowCjk.includes("中") && narrowCjk.includes("文"), `${plugin.name}: narrow CJK output lost text:\n${narrowCjk}`);

    // Real ToolExecutionComponent session replay (updateResult without setArgsComplete) must settle cleanly.
    themeModule.setThemeInstance(plugin.theme);
    const replay = new ToolExecutionComponent(
      "grep",
      `replay-${plugin.name}`,
      { pattern: "target" },
      { showImages: false },
      {
        name: "grep",
        label: "grep",
        description: "grep",
        parameters: {} as never,
        execute: async () => ({ content: [], details: undefined }),
        ...grep,
      },
      { requestRender() {} } as unknown as TUI,
      "/repo",
    );
    replay.updateResult({ content: [{ type: "text", text: "src/a.ts:1: target" }], isError: false, details: {} });
    const replayedRawLines = replay.render(80);
    const replayedText = replayedRawLines.map(stripTerminalSequences).join("\n");
    assert.match(replayedText, plugin.matchOne, `${plugin.name}: replay missing result:\n${replayedText}`);
    if (plugin.name === "claude-code-ui") {
      const headingRaw = replayedRawLines.find((line) => stripTerminalSequences(line).includes("Search(")) ?? "";
      assert.ok(
        headingRaw.includes(plugin.theme.fg("success", "●")),
        `${plugin.name}: replayed completed heading must use theme success dot color:\n${JSON.stringify(headingRaw)}`,
      );
    } else if (plugin.name === "antigravity-ui") {
      assert.ok(replayedText.includes("▸ Searched"), `${plugin.name}: replay missing Searched heading:\n${replayedText}`);
      assert.ok(!replayedText.includes("Searching"), `${plugin.name}: replay stuck in Searching state:\n${replayedText}`);
    } else {
      assert.ok(replayedText.includes("• Explored"), `${plugin.name}: replay missing Explored heading:\n${replayedText}`);
      assert.ok(!replayedText.includes("• Exploring"), `${plugin.name}: replay stuck in Exploring state:\n${replayedText}`);
    }
  }
});

test("visibleWidth preserves exact display widths for box-drawing, blocks, CJK, ANSI, APC cursor markers, and double lightning", () => {
  assert.equal(visibleWidth("┌──┐│"), 5);
  assert.equal(visibleWidth("▐▛███▜▌"), 7);
  assert.equal(visibleWidth("▄▀▀▄"), 4);
  assert.equal(visibleWidth("中文AB"), 6);
  assert.equal(visibleWidth("\x1b[38;2;120;180;255mhello\x1b[0m"), 5);
  assert.equal(visibleWidth("\x1b_pi:c\x07"), 0);
  assert.equal(visibleWidth("ab\x1b_pi:c\x07cd"), 4);
  assert.equal(visibleWidth("a\x1b_pi:fc\x07$skill\x1b_pi:/fc\x07b"), 8);
  assert.equal(visibleWidth("⚡"), 2);
  assert.equal(visibleWidth("⚡⚡"), 4);
});

test("streaming Markdown updates match fresh Markdown line-for-line across all three theme formatters", () => {
  initTheme("dark", false);
  const mdTheme = getMarkdownTheme();
  const chunks = [
    "# Summary\n\nFirst paragraph with ",
    "`inline code` and **bold** text.\n\n",
    "- item one\n- item two\n\n",
    "```ts\nconst answer = 42;\n```\n\n",
    "| key | val |\n| --- | --- |\n| a | 中文 |\n",
  ];
  const fullSource = chunks.join("");
  const formatters = [
    { name: "codex-ui", format: formatCodexMarkdown },
    { name: "claude-code-ui", format: formatClaudeMarkdown },
    { name: "antigravity-ui", format: formatAntigravityMarkdown },
  ] as const;

  for (const { name, format } of formatters) {
    const streaming = new Markdown("", 0, 0, mdTheme);
    let accumulated = "";
    for (const chunk of chunks) {
      accumulated += chunk;
      streaming.setText(format(accumulated, { messageType: "assistant" }));
      streaming.render(64);
    }
    const streamedLines = streaming.render(64);
    const freshLines = new Markdown(format(fullSource, { messageType: "assistant" }), 0, 0, mdTheme).render(64);
    assert.deepEqual(streamedLines, freshLines, `${name}: streaming Markdown diverged from fresh Markdown`);
  }
});
