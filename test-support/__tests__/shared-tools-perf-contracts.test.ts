import assert from "node:assert/strict";
import { test } from "vitest";
import { initTheme, ToolExecutionComponent, type ExtensionAPI, type Theme, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { clean, ResultCache } from "../../shared/ui/codemode-data.js";
import { CodemodeStore } from "../../shared/ui/codemode-model.js";
import { CodemodePresentation } from "../../shared/ui/codemode-presentation.js";
import { registerRemoteToolRenderers } from "../../shared/ui/mcp-tool-renderers.js";
import { registerTools, type ToolLayout } from "../../shared/ui/native-tools.js";
import { antigravityTools } from "../../extensions/antigravity-ui/src/tools.js";
import { claudeTools } from "../../extensions/claude-code-ui/src/tools.js";
import { ToolRenderCache } from "../../shared/ui/render-cache.js";
import { codexTools } from "../../extensions/codex-ui/src/tools.js";
import { codexToolPresentation } from "../../extensions/codex-ui/src/remote-tools.js";

function legacyClean(value: unknown, limit = 4096): string {
  return stripTerminalSequences(String(value ?? "").slice(0, limit))
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "")
    .replace(/\t/gu, "  ");
}

function createStubTheme(colorTag = "31"): Theme {
  return {
    name: "stub",
    appearance: "dark",
    fg: (_token: string, text: string) => `\x1b[${colorTag}m${text}\x1b[39m`,
    bg: (_token: string, text: string) => `\x1b[40m${text}\x1b[49m`,
    bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
    getFgAnsi: () => `\x1b[${colorTag}m`,
    getBgAnsi: () => "\x1b[40m",
    getColorMode: () => "truecolor",
  } as unknown as Theme;
}

test("codemode clean matches legacy stripTerminalSequences and control filtering", () => {
  const samples = [
    "",
    "plain ascii\nline 2",
    "tabs\there\tand\tthere",
    "\x1b[31mred\x1b[0m and \x1b]8;;https://example.com\x07link\x1b]8;;\x07",
    "\x1b_pi:c\x07visible\x1b_pi:fc\x07x\x1b_pi:/fc\x07",
    "lone \x1b escape and \x1b[31unclosed",
    "bidi \u202a\u202e\u2066\u2069 and C0 \x00\x07\x0b\x0c\x1f and C1 \u007f\u009f",
    "中文 🎉 café\tline\nnext",
  ];
  for (const sample of samples) {
    assert.equal(clean(sample, 4096), legacyClean(sample, 4096));
    assert.equal(clean(sample, 12), legacyClean(sample, 12));
  }
});

test("Codemode rows change revision only when their visible script or truncation changes", () => {
  const store = new CodemodeStore();
  const tabbedScript = "function run() {\n\treturn 1;\n}";
  const row = store.ensure("cm-1", tabbedScript);
  assert.equal(row.code, "function run() {\n  return 1;\n}");
  const revAfterFirst = row.revision;

  store.ensure("cm-1", tabbedScript);
  assert.equal(row.revision, revAfterFirst, "unchanged rawCode with tabs must not bump row.revision");

  const longScript = `${"x".repeat(70000)}\t`;
  const rowLong = store.ensure("cm-2", longScript);
  assert.equal(rowLong.incomplete, true);
  const longRev = rowLong.revision;
  store.ensure("cm-2", longScript);
  assert.equal(rowLong.revision, longRev, "unchanged clipped script");
  assert.equal(rowLong.code.length, 65536);
  store.ensure("cm-2", longScript + "different suffix");
  assert.equal(rowLong.revision, longRev);
  store.ensure("cm-2", "Z" + longScript);
  assert.equal(rowLong.revision, longRev + 1);
  assert.ok(rowLong.code.startsWith("Z"));
});

test("CodemodeStore tracks per-row result eviction and isolates unrelated codemode rows", () => {
  const results = new ResultCache(2000, 1800);
  const store = new CodemodeStore({ rows: 32, calls: 1024 }, results);
  const theme = createStubTheme();
  const presentation = new CodemodePresentation(store, new Map<string, ToolRenderers>(), codexTools);

  store.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "row-a", args: { code: "a()" } });
  store.event({ type: "tool_execution_start", toolName: "read", toolCallId: "row-a/1", parentToolCallId: "row-a", args: { path: "a.ts" } });
  store.event({
    type: "tool_execution_end",
    toolName: "read",
    toolCallId: "row-a/1",
    parentToolCallId: "row-a",
    result: { content: [{ type: "text", text: "a".repeat(300) }] },
  });
  store.event({ type: "tool_execution_end", toolName: "codemode", toolCallId: "row-a", result: { content: [{ type: "text", text: "ok" }] } });

  store.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "row-b", args: { code: "b()" } });
  store.event({ type: "tool_execution_start", toolName: "read", toolCallId: "row-b/1", parentToolCallId: "row-b", args: { path: "b.ts" } });

  const rowA = store.get("row-a")!;
  const rowB = store.get("row-b")!;
  const revABefore = rowA.revision;

  // Render rowA expanded into presentation cache.
  const treeA1 = presentation.tree(rowA, theme, 80, true, "/tmp", "ctrl+o");
  const hitsBefore = presentation.stats().layouts.hits;

  // Small update in rowB (does NOT evict rowA/1) must NOT bump rowA.revision or bust rowA's tree cache.
  store.event({
    type: "tool_execution_update",
    toolName: "read",
    toolCallId: "row-b/1",
    parentToolCallId: "row-b",
    partialResult: { content: [{ type: "text", text: "tiny" }] },
  });
  assert.equal(rowA.revision, revABefore);
  assert.ok(rowB.revision > 0);
  const treeA2 = presentation.tree(rowA, theme, 80, true, "/tmp", "ctrl+o");
  assert.strictEqual(treeA2, treeA1);
  assert.equal(presentation.stats().layouts.hits, hitsBefore + 1);

  // Scoped inspector invalidation must not wipe rowA's cached tree.
  presentation.clearInspector();
  const treeA3 = presentation.tree(rowA, theme, 80, true, "/tmp", "ctrl+o");
  assert.strictEqual(treeA3, treeA1);

  // Large write in rowB that evicts rowA/1 from ResultCache MUST bump rowA.revision.
  store.event({
    type: "tool_execution_end",
    toolName: "read",
    toolCallId: "row-b/1",
    parentToolCallId: "row-b",
    result: { content: [{ type: "text", text: "b".repeat(600) }] },
  });
  assert.equal(results.get("row-a/1"), undefined);
  assert.ok(rowA.revision > revABefore, "evicting rowA's child result must increment rowA.revision");
});

test("registerRemoteToolRenderers preserves state.revision across identical renderResult calls", () => {
  const renderCache = new ToolRenderCache();
  let resolver: ((name: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined) | undefined;
  const pi = {
    on() {},
    registerToolRenderer(fn: (name: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined) {
      resolver = fn;
    },
  } as unknown as ExtensionAPI;

  registerRemoteToolRenderers(pi, codexToolPresentation, { renderCache });
  assert.ok(resolver);
  const renderer = resolver("mcp__github__search_issues", () => undefined);
  assert.ok(renderer?.renderResult);

  const args = { query: "cache", token: "secret-abc-123" };
  const content = [
    { type: "text" as const, text: "unchanged heading" },
    { type: "text" as const, text: "result 2" },
  ];
  const state: Record<string, unknown> = {};
  const theme = createStubTheme("32");

  const makeCtx = (lastComponent?: unknown) => ({
    toolCallId: "mcp-1",
    args,
    state,
    lastComponent,
    cwd: "/tmp",
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded: true,
    showImages: false,
    isError: false,
    durationMs: 120,
    outputPad: 0,
    invalidate() {},
  });

  const comp1 = renderer.renderResult({ content, details: undefined }, { expanded: true, isPartial: false }, theme, makeCtx() as never);
  const lines1 = comp1.render(100);
  const rev1 = state.revision;
  assert.equal(rev1, 1);
  assert.ok(!lines1.join("\n").includes("secret-abc-123"));

  const hitsBefore = renderCache.stats().layouts.hits;
  const comp2 = renderer.renderResult({ content, details: undefined }, { expanded: true, isPartial: false }, theme, makeCtx(comp1) as never);
  comp2.invalidate();
  const lines2 = comp2.render(100);
  assert.equal(state.revision, rev1, "unchanged inputs must not bump state.revision");
  assert.deepEqual(lines2, lines1);
  assert.ok(renderCache.stats().layouts.hits > hitsBefore, "ToolRenderCache should hit when revision is preserved");

  // The host may reuse both the array and the text block, even for successive results of equal size.
  for (const count of [3, 4]) {
    content[1]!.text = `result ${count}`;
    args.query = `query ${count}`;
    const updated: typeof comp1 = renderer.renderResult({ content, details: undefined }, { expanded: true, isPartial: false }, theme, makeCtx(comp2) as never);
    const fresh: typeof comp1 = renderer.renderResult({ content, details: undefined }, { expanded: true, isPartial: false }, theme, { ...makeCtx(), state: {} } as never);
    const lines: readonly string[] = updated.render(100);
    assert.deepEqual(lines, fresh.render(100));
    assert.match(stripTerminalSequences(lines.join("\n")), new RegExp(`result ${count}`));
    assert.ok(!JSON.stringify(state).includes("secret-abc-123"));
  }
});

function mount(layout: ToolLayout, name: string, args: object) {
  const tools = registerTools(layout, { registerTool() {}, on() {} } as unknown as ExtensionAPI);
  const row = new ToolExecutionComponent(name, "call", args, { showImages: false, outputPad: 1 },
    tools.get(name), { requestRender() {} } as never, "/repo");
  row.setArgsComplete();
  row.markExecutionStarted();
  return row;
}

for (const [name, layout] of Object.entries({ codexTools, claudeTools, antigravityTools })) {
  test(`${name} renders the current shell capture after collapsed replacements and skipped revisions`, () => {
    initTheme("dark", false);
    const create = () => mount(layout, "bash", { command: "build" });
    const row = create();
    const block = { type: "text", text: "" };
    const result = { content: [block], isError: false };
    const lines = Array.from({ length: 55 }, (_, i) => `    line ${i} ${"word ".repeat(12)}`);
    const check = (expanded: boolean, width: number, partial = true, reuse = false) => {
      block.text = lines.join("\n");
      row.setExpanded(expanded);
      row.updateResult(reuse ? result : structuredClone(result), partial);
      const fresh = create();
      fresh.setExpanded(expanded);
      fresh.updateResult(structuredClone(result), partial);
      assert.deepEqual(row.render(width), fresh.render(width));
    };

    check(true, 80);
    lines[24] = "    replaced while folded";
    check(false, 80);
    lines.push("    suffix 中文 🚀", "   ", "", "   ", "    " + "unbreakable".repeat(12));
    check(false, 80);
    lines.push("    one more suffix");
    check(true, 80);
    lines.splice(0, 9);
    lines.push("dedent all rows");
    check(true, 31, true, true);
    lines[5] = "mutated in place";
    check(true, 31, true, true);
    lines.splice(0, lines.length, "head", "\x1b[?25lone", "", "", "two");
    check(true, 31);
    lines.splice(0, lines.length, "head", "\x1b]title", "hidden\x07visible");
    check(true, 31);
    check(false, 80, false);
    check(true, 80, false);
  });

  test(`${name} replaces a mounted Write diff through missing details, errors and in-place patch edits`, () => {
    initTheme("dark", false);
    const create = () => mount(layout, "write", { path: "demo.ts", content: "export const i = 1;\n" });
    const row = create();
    row.setExpanded(true);
    const change = { version: 1, action: "Added", patch: "@@ -0,0 +1 @@\n+export const i = 1;\n" };
    const details = { codexWrite: change };
    for (const stage of ["patch", "legacy", "patch", "error", "patch", "replace"]) {
      if (stage === "replace") change.patch = change.patch.replace("1;", "2;");
      const result = {
        content: [{ type: "text", text: stage === "error" ? "disk full" : "ok" }],
        details: stage === "legacy" ? undefined : details,
        isError: stage === "error",
      };
      row.updateResult(result, false);
      const fresh = create();
      fresh.setExpanded(true);
      fresh.updateResult(structuredClone(result), false);
      for (const width of [90, 26, 90]) assert.deepEqual(row.render(width), fresh.render(width), stage);
    }
  });
}
