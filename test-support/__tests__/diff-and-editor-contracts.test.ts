import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import {
  collapseVisualDiffRows,
  countHiddenSourceLines,
  type DiffView,
  type DisplayDiffLine,
  type SourceLineCount,
  type VisualRowCount,
} from "../../shared/ui/native-tools.js";
import { middleEllipsis } from "../../shared/ui/layout.js";
import { elapsedLabel } from "../../shared/ui/working-session.js";
import { codexTools, renderDiffTruncationFooter } from "../../extensions/codex-ui/src/tools.js";
import { renderClaudeDiffTruncation } from "../../extensions/claude-code-ui/src/claude-tools.js";
import { renderClaudeFooter } from "../../extensions/claude-code-ui/src/claude-components.js";
import { renderAntigravityDiffTruncation } from "../../extensions/antigravity-ui/src/tools.js";
import { renderAntigravityFooter } from "../../extensions/antigravity-ui/src/footer.js";

const themeModule = await import(
  pathToFileURL(resolve("node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js")).href
) as { loadThemeFromPath: (path: string, mode?: "truecolor" | "256color") => Theme };

test("DiffView omits bare remaining and diff truncation renderers reject mismatched line units at compile time", () => {
  const theme = themeModule.loadThemeFromPath(resolve("extensions/codex-ui/themes/codex-pi.json"), "truecolor");
  const lines: DisplayDiffLine[] = [
    { kind: "added", lineNumber: 1, text: "alpha" },
    { kind: "added", lineNumber: 2, text: "beta" },
    { kind: "added", lineNumber: 3, text: "gamma" },
    { kind: "added", lineNumber: 4, text: "delta" },
  ];
  const visible = lines.slice(0, 3);
  const hiddenSource: SourceLineCount = countHiddenSourceLines(lines, visible);
  const collapsed = collapseVisualDiffRows(
    ["r1", "r2", "r3", "r4", "r5"],
    lines,
    visible.length,
    3,
    () => 7 as VisualRowCount,
  );
  const hiddenVisual: VisualRowCount = collapsed.hiddenRows;

  assert.equal(hiddenSource, 1);
  assert.equal(hiddenVisual, 9);
  assert.match(stripTerminalSequences(renderDiffTruncationFooter(hiddenVisual, theme, 80, "ctrl+o")), /\+9 lines/);
  assert.match(stripTerminalSequences(renderClaudeDiffTruncation(hiddenSource, theme, 80, "ctrl+o")), /\+1 lines/);
  assert.match(stripTerminalSequences(renderAntigravityDiffTruncation(hiddenSource, theme, 80, "ctrl+o")), /\+1 line/);

  // Compile-time counterexamples verified by `pnpm run typecheck:tests`:
  const checkTypes = (view: DiffView) => {
    // @ts-expect-error DiffView must not expose a bare source-line `remaining` number.
    void view.remaining;
    // @ts-expect-error collapseVisualDiffRows rejects trailing counters returning raw SourceLineCount.
    collapseVisualDiffRows(["r1"], lines, visible.length, 3, () => countHiddenSourceLines(lines, visible));
    // @ts-expect-error Codex visual diff footer rejects raw SourceLineCount.
    renderDiffTruncationFooter(hiddenSource, theme, 80, "ctrl+o");
    // @ts-expect-error Claude source diff footer rejects VisualRowCount.
    renderClaudeDiffTruncation(hiddenVisual, theme, 80, "ctrl+o");
    // @ts-expect-error Antigravity source diff footer rejects VisualRowCount.
    renderAntigravityDiffTruncation(hiddenVisual, theme, 80, "ctrl+o");
  };
  assert.equal(typeof checkTypes, "function");
});

test("Codex folded diff hidden-row footer matches wrapTextWithAnsi row counts across widths and content kinds", () => {
  const theme = themeModule.loadThemeFromPath(resolve("extensions/codex-ui/themes/codex-pi.json"), "truecolor");
  // 16-digit line numbers widen the gutter (4 indent + 16 digits + space + sign = 22 columns) so the footer
  // stays readable even when codeRoom is 1.
  const firstLineNumber = 1_000_000_000_000_000;
  const gutter = 22;
  const identifier = "a_very_long_identifier_".repeat(12).slice(0, 270);
  for (const codeRoom of [1, 2, 22, 81, 120]) {
    const samples = [
      identifier,
      "x".repeat(codeRoom),
      "y".repeat(codeRoom + 1),
      "z".repeat(codeRoom * 3),
      "q".repeat(codeRoom * 3 + 1),
      "const value = computeSomething(alpha, beta, gamma) + another_term * factor; ".repeat(4),
      "word ".repeat(codeRoom + 3),
      "混合CJK文本withASCII标识符_and_更多中文字符".repeat(4),
      "\tindented_with_tab\tand_more_tabs_here_to_wrap".repeat(3),
      "\x1b[31mred_ansi_token_without_spaces\x1b[39m".repeat(5),
      "emoji🚀rocket_and_text".repeat(6),
    ];
    for (const text of samples) {
      const allLines: DisplayDiffLine[] = [
        { kind: "added", lineNumber: firstLineNumber, text: "h" },
        { kind: "added", lineNumber: firstLineNumber + 1, text },
      ];
      const rendered = codexTools.diff({
        tool: "edit",
        path: "",
        visible: allLines.slice(0, 1),
        allLines,
        collapsedLimit: 3,
        highlighted: ["h"],
        stats: { added: 2, removed: 0 },
        pureAddition: true,
        expanded: false,
        theme,
        width: codeRoom + gutter,
        expandKeys: "",
      });
      const expected = wrapTextWithAnsi(text, codeRoom).length;
      const footer = stripTerminalSequences(rendered.at(-1) ?? "");
      const match = /\+(\d+) lines?/.exec(footer);
      assert.ok(match, `codeRoom=${codeRoom} missing footer for ${JSON.stringify(text.slice(0, 24))}: ${footer}`);
      assert.equal(Number(match[1]), expected, `codeRoom=${codeRoom} row mismatch for ${JSON.stringify(text.slice(0, 24))}`);
    }
  }
});

test("shared middleEllipsis, elapsedLabel, and ClaudeFooter narrow layouts stay within width bounds", () => {
  for (const width of [0, 1, 4, 8, 16, 24]) {
    const cjkPath = "/Users/demo/中文目录/🚀项目/src/components/index.ts";
    const shortened = middleEllipsis(cjkPath, width);
    assert.ok(visibleWidth(shortened) <= width, `width=${width} overflowed: ${shortened}`);
  }
  assert.equal(elapsedLabel(-500), "0s");
  assert.equal(elapsedLabel(65_000), "1m 05s");
  assert.equal(elapsedLabel(3_661_000), "1h 01m 01s");

  const claudeTheme = themeModule.loadThemeFromPath(resolve("extensions/claude-code-ui/themes/claude-code.json"), "truecolor");
  for (const width of [6, 12, 20, 40]) {
    const lines = renderClaudeFooter({
      width,
      modelId: "claude-opus-5-5",
      thinking: "medium",
      bashMode: false,
      branch: "feat/very-long-branch-name",
      contextPercent: 42,
      rate: "≈134 t/s",
      status: "syncing status",
      theme: claudeTheme,
    });
    assert.ok(lines.length >= 1);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= width, `ClaudeFooter width=${width} overflowed: ${stripTerminalSequences(line)}`);
    }
  }

  const agTheme = themeModule.loadThemeFromPath(resolve("extensions/antigravity-ui/themes/antigravity-pi.json"), "truecolor");
  for (const width of [6, 12, 20, 40]) {
    const lines = renderAntigravityFooter({
      width,
      modelId: "gpt-5.4",
      cwd: "/Users/demo/project",
      home: "/Users/demo",
      branch: "feat/very-long-branch-name",
      bashMode: false,
      status: "syncing status",
      thinkingKey: "shift+tab",
      expandKey: "ctrl+o",
      submitKey: "enter",
      clearKey: "ctrl+c",
      theme: agTheme,
    });
    assert.ok(lines.length >= 1);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= width, `AntigravityFooter width=${width} overflowed: ${stripTerminalSequences(line)}`);
    }
  }
});
