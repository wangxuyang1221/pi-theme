import { codexTools } from "../src/tools.js";
import { claudeTools, registerClaudeTools } from "../../claude-code-ui/src/tools.js";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { test } from "vitest";
import { initTheme, loadThemeFromPath, setThemeInstance, theme } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { loadAllHighlightLanguages } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/utils/syntax-highlight.js";
import { CodemodeStore } from "../../../shared/ui/codemode-model.js";
import { CodemodePresentation } from "../../../shared/ui/codemode-presentation.js";
import { hostKeybindingHints } from "../../../shared/ui/keybinding-hints.js";
import { registerCodexTools } from "../src/tools.js";

const samples = [
  { path: "fixture.ts", code: "const flag = true;", token: "syntaxKeyword", fragment: "const" },
  { path: "fixture.c", code: "#define FLAG 1", token: "muted", fragment: "#" },
];
const cases = ["edit", "write"].flatMap(name => samples.map(sample => ({ name, ...sample })));

test.each(cases)("$name diff follows $token in the tool, tree and inspector", ({ name, path, code, token, fragment }) => {
  const directory = mkdtempSync(join(tmpdir(), "codemode-theme-"));
  const file = join(directory, "theme.json");
  const palette = JSON.parse(readFileSync("extensions/codex-ui/themes/codex-pi.json", "utf8"));
  function recolor(color: string) {
    palette.colors[token] = color;
    writeFileSync(file, JSON.stringify(palette));
    setThemeInstance(loadThemeFromPath(file, "truecolor"));
  }
  try {
    const renderers = registerCodexTools({ registerTool() {}, on() {} } as unknown as ExtensionAPI);
    const store = new CodemodeStore();
    store.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "p" });
    const call = { toolName: name, toolCallId: "p/1", parentToolCallId: "p" };
    const args = { path, content: code, edits: [] };
    store.event({ ...call, type: "tool_execution_start", args });
    const details = name === "edit" ? { diff: `+1 ${code}` } : {
      codexWrite: { version: 1, action: "Added", patch: `@@ -0,0 +1 @@\n+${code}` },
    };
    const result = { content: [], details };
    store.event({ ...call, type: "tool_execution_end", result });
    const row = store.get("p")!;
    function mount() {
      const view = new CodemodePresentation(store, renderers, codexTools);
      const context = { ...hostKeybindingHints({}), toolCallId: call.toolCallId, args, state: {}, cwd: directory,
        lastComponent: undefined, executionStarted: true, argsComplete: true, isPartial: false, expanded: true,
        showImages: false, isError: false, durationMs: undefined, outputPad: 0, invalidate() {} };
      const direct = renderers.get(name)!.renderResult!(result, { expanded: true, isPartial: false }, theme, context);
      return () => {
        direct.invalidate();
        return [
          direct.render(100),
          view.tree(row, theme, 100, true, directory, "ctrl+o"),
          view.detail(row, { tab: "Calls", selected: 0, scroll: 0 }, theme, 100, directory),
        ];
      };
    }
    recolor("#ff0000");
    const draw = mount();
    for (const lines of draw()) assert.ok(lines.join("\n").includes(`38;2;255;0;0m${fragment}`));
    recolor("#00ff00");
    const drawFresh = mount();
    const expected = drawFresh();
    for (const lines of expected) assert.ok(lines.join("\n").includes(`38;2;0;255;0m${fragment}`));
    assert.deepEqual(draw(), expected);
  } finally {
    initTheme("dark", false);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("bash command highlighting follows syntaxKeyword in the tool and codemode tree", () => {
  const directory = mkdtempSync(join(tmpdir(), "codemode-bash-theme-"));
  const file = join(directory, "theme.json");
  const palette = JSON.parse(readFileSync("extensions/codex-ui/themes/codex-pi.json", "utf8"));
  function recolor(color: string) {
    palette.colors.syntaxKeyword = color;
    writeFileSync(file, JSON.stringify(palette));
    setThemeInstance(loadThemeFromPath(file, "truecolor"));
  }
  try {
    const renderers = registerCodexTools({ registerTool() {}, on() {} } as unknown as ExtensionAPI);
    const store = new CodemodeStore();
    store.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "p" });
    const call = { toolName: "bash", toolCallId: "p/1", parentToolCallId: "p" };
    const args = { command: "if true; then echo ok; fi" };
    store.event({ ...call, type: "tool_execution_start", args });
    const result = { content: [{ type: "text" as const, text: "ok" }], details: undefined };
    store.event({ ...call, type: "tool_execution_end", result });
    const row = store.get("p")!;
    function mount() {
      const view = new CodemodePresentation(store, renderers, codexTools);
      const context = { ...hostKeybindingHints({}), toolCallId: call.toolCallId, args, state: {}, cwd: directory,
        lastComponent: undefined, executionStarted: true, argsComplete: true, isPartial: false, expanded: true,
        showImages: false, isError: false, durationMs: undefined, outputPad: 0, invalidate() {} };
      const directCall = renderers.get("bash")!.renderCall!(args, theme, context);
      renderers.get("bash")!.renderResult!(result, { expanded: true, isPartial: false }, theme, context);
      return () => {
        directCall.invalidate();
        return [
          directCall.render(100),
          view.tree(row, theme, 100, true, directory, "ctrl+o"),
        ];
      };
    }
    recolor("#ff0000");
    const draw = mount();
    for (const lines of draw()) assert.ok(lines.join("\n").includes("38;2;255;0;0mif"));
    recolor("#00ff00");
    const drawFresh = mount();
    const expected = drawFresh();
    for (const lines of expected) assert.ok(lines.join("\n").includes("38;2;0;255;0mif"));
    assert.deepEqual(draw(), expected);
  } finally {
    initTheme("dark", false);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("claude nested read in codemode tree follows syntaxKeyword changes", () => {
  const directory = mkdtempSync(join(tmpdir(), "codemode-read-theme-"));
  const file = join(directory, "theme.json");
  const palette = JSON.parse(readFileSync("extensions/claude-code-ui/themes/claude-code.json", "utf8"));
  function recolor(color: string) {
    palette.colors.syntaxKeyword = color;
    writeFileSync(file, JSON.stringify(palette));
    setThemeInstance(loadThemeFromPath(file, "truecolor"));
  }
  try {
    const renderers = registerClaudeTools({ registerTool() {}, on() {} } as unknown as ExtensionAPI);
    const store = new CodemodeStore();
    store.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "p" });
    const call = { toolName: "read", toolCallId: "p/1", parentToolCallId: "p" };
    store.event({ ...call, type: "tool_execution_start", args: { path: "fixture.ts" } });
    store.event({ ...call, type: "tool_execution_end", result: { content: [{ type: "text" as const, text: "const flag = true;" }] } });
    const row = store.get("p")!;
    const mount = () => {
      const view = new CodemodePresentation(store, renderers, claudeTools);
      return () => view.tree(row, theme, 100, true, directory, "ctrl+o");
    };
    recolor("#ff0000");
    const draw = mount();
    assert.ok(draw().join("\n").includes("38;2;255;0;0mconst"));
    recolor("#00ff00");
    const expected = mount()();
    assert.ok(expected.join("\n").includes("38;2;0;255;0mconst"));
    assert.deepEqual(draw(), expected);
  } finally {
    initTheme("dark", false);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("codex nested failed edit in codemode tree follows thinkingHigh changes", () => {
  const directory = mkdtempSync(join(tmpdir(), "codemode-thinking-high-theme-"));
  const file = join(directory, "theme.json");
  const palette = JSON.parse(readFileSync("extensions/codex-ui/themes/codex-pi.json", "utf8"));
  function recolor(color: string) {
    palette.colors.thinkingHigh = color;
    writeFileSync(file, JSON.stringify(palette));
    setThemeInstance(loadThemeFromPath(file, "truecolor"));
  }
  try {
    const renderers = registerCodexTools({ registerTool() {}, on() {} } as unknown as ExtensionAPI);
    const store = new CodemodeStore();
    store.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "p" });
    const call = { toolName: "edit", toolCallId: "p/1", parentToolCallId: "p" };
    store.event({ ...call, type: "tool_execution_start", args: { path: "fixture.ts", edits: [] } });
    store.event({
      ...call,
      type: "tool_execution_end",
      isError: true,
      result: { content: [{ type: "text" as const, text: "Failed to apply patch" }] },
    });
    const row = store.get("p")!;
    const mount = () => {
      const view = new CodemodePresentation(store, renderers, codexTools);
      return () => [
        view.tree(row, theme, 100, true, directory, "ctrl+o"),
        view.detail(row, { tab: "Calls", selected: 0, scroll: 0 }, theme, 100, directory),
      ];
    };
    recolor("#ff0000");
    const draw = mount();
    for (const lines of draw()) assert.ok(lines.join("\n").includes("38;2;255;0;0m"));
    recolor("#00ff00");
    const expected = mount()();
    for (const lines of expected) assert.ok(lines.join("\n").includes("38;2;0;255;0m"));
    assert.deepEqual(draw(), expected);
  } finally {
    initTheme("dark", false);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("codemode nested sql read invalidates outer and child caches after lazy grammar loading", async () => {
  const directory = mkdtempSync(join(tmpdir(), "codemode-sql-lazy-"));
  try {
    setThemeInstance(loadThemeFromPath("extensions/claude-code-ui/themes/claude-code.json", "truecolor"));
    const renderers = registerClaudeTools({ registerTool() {}, on() {} } as unknown as ExtensionAPI);
    const store = new CodemodeStore();
    store.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "p" });
    const call = { toolName: "read", toolCallId: "p/1", parentToolCallId: "p" };
    store.event({ ...call, type: "tool_execution_start", args: { path: "query.sql" } });
    store.event({ ...call, type: "tool_execution_end", result: { content: [{ type: "text" as const, text: "SELECT 1;" }] } });
    const row = store.get("p")!;
    const mounted = new CodemodePresentation(store, renderers, claudeTools);
    const before = mounted.tree(row, theme, 100, true, directory, "ctrl+o");
    await loadAllHighlightLanguages();
    const after = mounted.tree(row, theme, 100, true, directory, "ctrl+o");
    const fresh = new CodemodePresentation(store, renderers, claudeTools).tree(row, theme, 100, true, directory, "ctrl+o");
    assert.deepEqual(after, fresh);
    assert.notDeepEqual(after, before, "mounted codemode sql read must pick up colors once sql loads");
  } finally {
    initTheme("dark", false);
    rmSync(directory, { recursive: true, force: true });
  }
});
