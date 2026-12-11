import assert from "node:assert/strict";
import { test } from "vitest";
import { generateUnifiedPatch, type ExtensionAPI, type Theme, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import { clean, ResultCache } from "../../shared/ui/codemode-data.js";
import { CodemodeStore } from "../../shared/ui/codemode-model.js";
import { CodemodePresentation } from "../../shared/ui/codemode-presentation.js";
import { prepareRemotePreview } from "../../shared/ui/mcp-tool-preview.js";
import { registerRemoteToolRenderers } from "../../shared/ui/mcp-tool-renderers.js";
import { getDisplayLineNumberWidth, type DisplayDiffLine } from "../../shared/ui/native-tools.js";
import { ReadGroups } from "../../shared/ui/read-groups.js";
import { ToolRenderCache } from "../../shared/ui/render-cache.js";
import { paintEditorFrameMentions, paintLineSpans } from "../../shared/ui/skill-mentions.js";
import { buildWriteUnifiedPatch } from "../../shared/ui/write-patch.js";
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

test("CodemodeStore.ensure skips redundant re-clean when rawCode with tabs or >64KiB is unchanged", () => {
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
  assert.equal(rowLong.revision, longRev, "unchanged >64KiB rawCode must not bump row.revision");
});

test("CodemodeStore tracks per-row resultsRevision and isolates unrelated codemode rows", () => {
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
  const revABefore = rowA.resultsRevision;

  // Render rowA expanded into presentation cache.
  const treeA1 = presentation.tree(rowA, theme, 80, true, "/tmp", "ctrl+o");
  const hitsBefore = presentation.stats().layouts.hits;

  // Small update in rowB (does NOT evict rowA/1) must NOT bump rowA.resultsRevision or bust rowA's tree cache.
  store.event({
    type: "tool_execution_update",
    toolName: "read",
    toolCallId: "row-b/1",
    parentToolCallId: "row-b",
    partialResult: { content: [{ type: "text", text: "tiny" }] },
  });
  assert.equal(rowA.resultsRevision, revABefore);
  assert.ok(rowB.resultsRevision > 0);
  const treeA2 = presentation.tree(rowA, theme, 80, true, "/tmp", "ctrl+o");
  assert.strictEqual(treeA2, treeA1);
  assert.equal(presentation.stats().layouts.hits, hitsBefore + 1);

  // Scoped inspector invalidation must not wipe rowA's cached tree.
  presentation.clearInspector();
  const treeA3 = presentation.tree(rowA, theme, 80, true, "/tmp", "ctrl+o");
  assert.strictEqual(treeA3, treeA1);

  // Large write in rowB that evicts rowA/1 from ResultCache MUST bump rowA.resultsRevision.
  store.event({
    type: "tool_execution_end",
    toolName: "read",
    toolCallId: "row-b/1",
    parentToolCallId: "row-b",
    result: { content: [{ type: "text", text: "b".repeat(600) }] },
  });
  assert.equal(results.get("row-a/1"), undefined);
  assert.ok(rowA.resultsRevision > revABefore, "evicting rowA's child result must increment rowA.resultsRevision");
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
  const content = [{ type: "text" as const, text: JSON.stringify({ ok: true, count: 2, api_key: "top-secret" }) }];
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
  assert.ok(!lines1.join("\n").includes("top-secret"));

  const hitsBefore = renderCache.stats().layouts.hits;
  const comp2 = renderer.renderResult({ content, details: undefined }, { expanded: true, isPartial: false }, theme, makeCtx(comp1) as never);
  comp2.invalidate();
  const lines2 = comp2.render(100);
  assert.equal(state.revision, rev1, "unchanged inputs must not bump state.revision");
  assert.deepEqual(lines2, lines1);
  assert.ok(renderCache.stats().layouts.hits > hitsBefore, "ToolRenderCache should hit when revision is preserved");
});

test("prepareRemotePreview derives redacted argumentLines and parses resource listings without double work", () => {
  const mcpPreview = prepareRemotePreview({
    toolName: "mcp__svc__op",
    args: { query: "hello", authorization: "Bearer should-hide" },
    result: { content: [{ type: "text", text: JSON.stringify({ items: [1, 2], secret: "hidden-val" }) }] },
    isPartial: false,
    isError: false,
    executionStarted: true,
  });
  assert.ok(mcpPreview.argumentSummary?.includes("[redacted]"));
  assert.ok(!mcpPreview.argumentSummary?.includes("should-hide"));
  assert.ok(mcpPreview.argumentLines.join("\n").includes("[redacted]"));
  assert.ok(!mcpPreview.argumentLines.join("\n").includes("should-hide"));
  assert.ok(mcpPreview.prettyJsonLines && mcpPreview.prettyJsonLines.length > 1);
  assert.ok(!mcpPreview.prettyJsonLines.join("\n").includes("hidden-val"));

  const listPreview = prepareRemotePreview({
    toolName: "list_mcp_resources",
    args: {},
    result: {
      content: [{
        type: "text",
        text: JSON.stringify({
          resources: [{ server: "docs", uri: "docs://guide.md", name: "Guide", mimeType: "text/markdown" }],
          nextCursor: "c2",
        }),
      }],
    },
    isPartial: false,
    isError: false,
    executionStarted: true,
  });
  assert.equal(listPreview.summary, "1 resource · More available");
  assert.deepEqual(listPreview.items, ["docs · docs://guide.md (Guide · text/markdown)"]);
  assert.equal(listPreview.prettyJsonLines, undefined);
});

test("ReadGroups.updateArgs updates active read arguments in O(1) and caches formatted path per cwd", () => {
  let formatCalls = 0;
  const groups = new ReadGroups(new ToolRenderCache(), (p, cwd) => {
    formatCalls++;
    return `${cwd}:${p}`;
  });
  const msg = {
    role: "assistant",
    content: [{ type: "toolCall", id: "r1", name: "read", arguments: { path: "a.ts", offset: 1, limit: 10 } }],
  };
  groups.discover(msg, true);
  assert.equal(formatCalls, 1);

  assert.equal(groups.updateArgs("r1", { path: "a.ts", offset: 1, limit: 10 }), true);
  assert.equal(formatCalls, 1, "identical path/offset/limit/cwd should not re-invoke formatPath");

  assert.equal(groups.updateArgs("r1", { path: "b.ts", offset: 1, limit: 10 }), true);
  assert.equal(formatCalls, 2);

  assert.equal(groups.updateArgs("unknown-id", { path: "c.ts" }), false);
});

test("getDisplayLineNumberWidth avoids loop stringifying while handling empty, large, and negative numbers", () => {
  const empty: DisplayDiffLine[] = [{ kind: "hunk", lineNumber: undefined, text: "⋮" }];
  assert.equal(getDisplayLineNumberWidth(empty), 1);

  const large: DisplayDiffLine[] = [
    { kind: "context", lineNumber: 9, text: "a" },
    { kind: "added", lineNumber: 10000, text: "b" },
    { kind: "removed", lineNumber: 42, text: "c" },
  ];
  assert.equal(getDisplayLineNumberWidth(large), 5);
});

test("buildWriteUnifiedPatch with middle-only interning and dense tables matches host generateUnifiedPatch", () => {
  const prefix = Array.from({ length: 200 }, (_, i) => `const keepTop${i} = ${i};`);
  const suffix = Array.from({ length: 200 }, (_, i) => `const keepBottom${i} = ${i};`);
  const oldMiddle = Array.from({ length: 260 }, (_, i) => `const oldVal${i} = ${i};`);
  const newMiddle = Array.from({ length: 260 }, (_, i) => (i % 5 === 0 ? `const newVal${i} = ${i * 2};` : `const oldVal${i} = ${i};`));
  const oldContent = [...prefix, ...oldMiddle, ...suffix].join("\n") + "\n";
  const newContent = [...prefix, ...newMiddle, ...suffix].join("\n") + "\n";

  const fastPatch = buildWriteUnifiedPatch("src/file.ts", oldContent, newContent);
  const hostPatch = generateUnifiedPatch("src/file.ts", oldContent, newContent);
  assert.equal(fastPatch, hostPatch);
});

test("skill-mentions single-pass tokenization preserves cursor APC markers and never emits bare reset", () => {
  const rendered = " use \x1b_pi:c\x07\x1b_pi:fc\x07$\x1b_pi:/fc\x07deploy and $lint ";
  const painted = paintEditorFrameMentions({
    lines: ["top", rendered, "bottom"],
    bottomBorderIndex: 2,
    hiddenAbove: 0,
    paddingX: 1,
    logicalLines: ["use $deploy and $lint"],
    visualLines: [{ logicalLine: 0, startCol: 0, length: 21 }],
    mentions: [
      { start: 4, end: 11, name: "deploy", manualOnly: false },
      { start: 16, end: 21, name: "lint", manualOnly: false },
    ],
    paintSeq: { open: "\x1b[36m", close: "\x1b[39m" },
  });
  const row = painted[1]!;
  assert.ok(row.includes("\x1b_pi:c\x07\x1b_pi:fc\x07$\x1b_pi:/fc\x07"));
  assert.ok(row.includes("\x1b[36mdeploy\x1b[39m"));
  assert.ok(row.includes("\x1b[36m$lint\x1b[39m"));
  assert.ok(!row.includes("\x1b[0m"));
  assert.equal(visibleWidth(row), visibleWidth(rendered));
  assert.equal(stripTerminalSequences(row), stripTerminalSequences(rendered));

  const unsorted = paintLineSpans("abcdef", [
    { start: 4, end: 6, open: "<2>", close: "</2>" },
    { start: 1, end: 3, open: "<1>", close: "</1>" },
  ]);
  assert.equal(unsorted, "a<1>bc</1>d<2>ef</2>");
});

test("CodemodeStore clips and detaches long scripts instead of retaining full rawCode", () => {
  const store = new CodemodeStore();
  const longCode = `\t${"x".repeat(65535)}${"y".repeat(200_000)}`;
  const row = store.ensure("cm-long", longCode);
  assert.equal(row.incomplete, true);
  assert.equal(row.rawCodeClipped, true);
  assert.ok(row.rawCodePrefix !== undefined && row.rawCodePrefix.length === 65536);
  assert.equal(row.revision, 1);

  // Repeated ensure with identical long script skips re-cleaning and keeps revision stable.
  store.ensure("cm-long", longCode);
  assert.equal(row.revision, 1);

  // Changing a byte inside the visible prefix updates cleaned code and bumps revision.
  const modified = `\tZ${"x".repeat(65534)}${"y".repeat(200_000)}`;
  store.ensure("cm-long", modified);
  assert.equal(row.revision, 2);
  assert.ok(row.code.startsWith("  Z"));
});
