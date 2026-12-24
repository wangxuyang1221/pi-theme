import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "vitest";
import {
  createEditToolDefinition,
  initTheme,
  ToolExecutionComponent,
  type ExtensionAPI,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import {
  collapseVisualDiffRows,
  countHiddenSourceLines,
  extractTrustedEditPatchPath,
  registerTools,
  type DiffView,
  type DisplayDiffLine,
  type SourceLineCount,
  type ToolLayout,
  type VisualRowCount,
} from "../../shared/ui/native-tools.js";
import { middleEllipsis } from "../../shared/ui/layout.js";
import { elapsedLabel } from "../../shared/ui/working-session.js";
import { codexTools, renderDiffTruncationFooter } from "../../extensions/codex-ui/src/tools.js";
import { claudeTools } from "../../extensions/claude-code-ui/src/tools.js";
import { renderClaudeDiffTruncation } from "../../extensions/claude-code-ui/src/claude-tools.js";
import { renderClaudeFooter } from "../../extensions/claude-code-ui/src/claude-components.js";
import { antigravityTools, renderAntigravityDiffTruncation } from "../../extensions/antigravity-ui/src/tools.js";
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

test("extractTrustedEditPatchPath validates single-file patches and rejects control chars, ambiguity, and mismatches", () => {
  const valid = "--- a b.txt\n+++ a b.txt\n@@ -1 +1 @@\n-old\n+new\n";
  assert.equal(extractTrustedEditPatchPath(valid, "a\u3000b.txt", "/repo"), "a b.txt");
  assert.equal(extractTrustedEditPatchPath(valid, "a b.txt", "/repo"), "a b.txt");
  // Patches for files without a trailing newline include `\ No newline at end of file` after the final hunk line.
  const noEolBoth = "--- a b.txt\n+++ a b.txt\n@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n";
  assert.equal(extractTrustedEditPatchPath(noEolBoth, "a\u3000b.txt", "/repo"), "a b.txt");
  const noEolNewOnly = "--- a b.txt\n+++ a b.txt\n@@ -1 +1 @@\n-old\n+new\n\\ No newline at end of file\n";
  assert.equal(extractTrustedEditPatchPath(noEolNewOnly, "a\u3000b.txt", "/repo"), "a b.txt");
  // Synthetic a/ prefix or unrelated target falls back safely.
  assert.equal(extractTrustedEditPatchPath("--- a/src/app.ts\n+++ a/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n", "src/app.ts", "/repo"), undefined);
  assert.equal(extractTrustedEditPatchPath("--- other.txt\n+++ other.txt\n@@ -1 +1 @@\n-old\n+new\n", "a\u3000b.txt", "/repo"), undefined);
  // Mismatched headers, control chars, /dev/null, missing hunks, or multi-file patches fall back safely.
  assert.equal(extractTrustedEditPatchPath("--- a b.txt\n+++ c d.txt\n@@ -1 +1 @@\n-old\n+new\n", "a b.txt", "/repo"), undefined);
  assert.equal(extractTrustedEditPatchPath("--- a\x1b[31mb.txt\n+++ a\x1b[31mb.txt\n@@ -1 +1 @@\n-old\n+new\n", "a\x1b[31mb.txt", "/repo"), undefined);
  assert.equal(extractTrustedEditPatchPath("--- /dev/null\n+++ /dev/null\n@@ -1 +1 @@\n-old\n+new\n", "/dev/null", "/repo"), undefined);
  assert.equal(extractTrustedEditPatchPath("--- a b.txt\n+++ a b.txt\nnot-a-hunk\n", "a b.txt", "/repo"), undefined);
  assert.equal(
    extractTrustedEditPatchPath(
      "--- a b.txt\n+++ a b.txt\n@@ -1 +1 @@\n-old\n+new\n--- a b.txt\n+++ a b.txt\n@@ -1 +1 @@\n-x\n+y\n",
      "a\u3000b.txt",
      "/repo",
    ),
    undefined,
  );
});

test("all three themes display Pi 1.11 resolved edit target on fallback, preserve exact hits, and avoid premature patch reads", async () => {
  initTheme("dark", false);
  const themes: Array<[string, ToolLayout]> = [
    ["codex-ui", codexTools],
    ["claude-code-ui", claudeTools],
    ["antigravity-ui", antigravityTools],
  ];
  const dir = mkdtempSync(join(tmpdir(), "pi-b4-edit-"));
  try {
    const setupTools = (layout: ToolLayout, customEdit = false) => {
      const registered = new Map<string, ToolDefinition>();
      const fakePi = {
        registerTool: (t: ToolDefinition) => registered.set(t.name, t),
        on: () => () => {},
      } as unknown as ExtensionAPI;
      registerTools(layout, fakePi, customEdit
        ? {
            read: undefined as never,
            write: undefined as never,
            bash: undefined as never,
            edit: ((cwd: string) => createEditToolDefinition(cwd)) as typeof createEditToolDefinition,
          }
        : undefined);
      return registered;
    };

    // 1) Fallback spelling: only `a b.txt` exists (both with and without trailing newline), edit requests `a　b.txt` (U+3000).
    for (const [suffix, initialBody, updatedBody] of [
      ["eol", "before\n", "after\n"],
      ["noeol", "before", "after"],
    ] as const) {
      for (const [name, layout] of themes) {
        const caseDir = join(dir, `fallback-${suffix}-${name}`);
        mkdirSync(caseDir, { recursive: true });
        const plainFile = join(caseDir, "a b.txt");
        writeFileSync(plainFile, initialBody, "utf8");

        const registered = setupTools(layout);
        const edit = registered.get("edit")!;
        const args = { path: "a\u3000b.txt", edits: [{ oldText: "before", newText: "after" }] };
        const execResult = await edit.execute("call-1", args, undefined, undefined, { cwd: caseDir } as never);
        assert.equal(readFileSync(plainFile, "utf8"), updatedBody);

        const row = new ToolExecutionComponent("edit", "call-1", args, { showImages: false }, edit, { requestRender() {} } as never, caseDir);
        row.setArgsComplete();
        row.markExecutionStarted();
        // While running, heading shows the requested path without peeking at any patch.
        assert.ok(row.render(80).map(stripTerminalSequences).join("\n").includes("a\u3000b.txt"));

        row.updateResult({ ...execResult, isError: false });
        for (const width of [80, 48, 100]) {
          const rendered = row.render(width).map(stripTerminalSequences).join("\n");
          assert.ok(rendered.includes("a b.txt"), `${name}/${suffix} width=${width} missing resolved spelling: ${rendered}`);
          assert.equal(rendered.includes("a\u3000b.txt"), false, `${name}/${suffix} width=${width} kept stale U+3000 spelling: ${rendered}`);
        }

        // History replay (fresh component with persisted result) also shows resolved spelling.
        const replayed = new ToolExecutionComponent("edit", "call-1", args, { showImages: false }, edit, { requestRender() {} } as never, caseDir);
        replayed.setArgsComplete();
        replayed.updateResult({ ...execResult, isError: false });
        const replayedText = replayed.render(80).map(stripTerminalSequences).join("\n");
        assert.ok(replayedText.includes("a b.txt"), `${name}/${suffix} replay missing resolved spelling`);
        assert.equal(replayedText.includes("a\u3000b.txt"), false, `${name}/${suffix} replay kept stale U+3000 spelling`);
      }
    }

    // 2) Both `a b.txt` and `a　b.txt` exist: Pi 1.11 edits and displays the exact `a　b.txt` hit.
    const exactDir = join(dir, "exact-both");
    mkdirSync(exactDir, { recursive: true });
    writeFileSync(join(exactDir, "a b.txt"), "plain\n", "utf8");
    writeFileSync(join(exactDir, "a\u3000b.txt"), "exact\n", "utf8");
    const exactEdit = setupTools(claudeTools).get("edit")!;
    const exactArgs = { path: "a\u3000b.txt", edits: [{ oldText: "exact", newText: "updated" }] };
    const exactRes = await exactEdit.execute("call-exact", exactArgs, undefined, undefined, { cwd: exactDir } as never);
    assert.equal(readFileSync(join(exactDir, "a b.txt"), "utf8"), "plain\n");
    assert.equal(readFileSync(join(exactDir, "a\u3000b.txt"), "utf8"), "updated\n");
    const exactRow = new ToolExecutionComponent("edit", "call-exact", exactArgs, { showImages: false }, exactEdit, { requestRender() {} } as never, exactDir);
    exactRow.updateResult({ ...exactRes, isError: false });
    const exactRendered = exactRow.render(80).map(stripTerminalSequences).join("\n");
    assert.ok(exactRendered.includes("a\u3000b.txt"));

    // 3) Real `write` preserves leading `@` and Unicode space; real `read` prefers exact spelling.
    const rwDir = join(dir, "exact-rw");
    mkdirSync(join(rwDir, "@d"), { recursive: true });
    const tools = setupTools(codexTools);
    await tools.get("write")!.execute("w1", { path: "@d/m\u3000n.txt", content: "exact-write" }, undefined, undefined, { cwd: rwDir } as never);
    assert.equal(readFileSync(join(rwDir, "@d", "m\u3000n.txt"), "utf8"), "exact-write");
    writeFileSync(join(rwDir, "@d", "m n.txt"), "plain-space", "utf8");
    const readExact = await tools.get("read")!.execute("r1", { path: "@d/m\u3000n.txt" }, undefined, undefined, { cwd: rwDir } as never);
    const readText = readExact.content.map((c) => ("text" in c ? c.text : "")).join("");
    assert.ok(readText.includes("exact-write"));

    // 4) Custom (non-builtin) edit factory never overrides heading path from patch.
    const customTools = new Map<string, ToolDefinition>();
    registerTools(
      codexTools,
      { registerTool: (t: ToolDefinition) => customTools.set(t.name, t), on: () => () => {} } as unknown as ExtensionAPI,
      {
        read: (cwd) => setupTools(codexTools).get("read")! as never,
        write: (cwd) => setupTools(codexTools).get("write")! as never,
        bash: (cwd) => setupTools(codexTools).get("bash")! as never,
        edit: (cwd) => createEditToolDefinition(cwd),
      },
    );
    const customEdit = customTools.get("edit")!;
    const customRow = new ToolExecutionComponent("edit", "c1", { path: "a\u3000b.txt", edits: [] }, { showImages: false }, customEdit, { requestRender() {} } as never, dir);
    customRow.updateResult({
      content: [{ type: "text", text: "ok" }],
      details: { patch: "--- a b.txt\n+++ a b.txt\n@@ -1 +1 @@\n-old\n+new\n", diff: "" },
      isError: false,
    });
    assert.ok(customRow.render(80).map(stripTerminalSequences).join("\n").includes("a\u3000b.txt"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
