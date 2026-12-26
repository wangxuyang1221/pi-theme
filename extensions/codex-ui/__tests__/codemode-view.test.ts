import { codexTools } from "../src/tools.js";
import assert from "node:assert/strict";
import { test } from "vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { CodemodeStore } from "../../../shared/ui/codemode-model.js";
import { renderCodemodeTree, treeCalls } from "../../../shared/ui/codemode-view.js";
import { CodemodePresentation } from "../../../shared/ui/codemode-presentation.js";
const theme = { fg: (_name: string, text: string) => text, bold: (text: string) => text } as Theme;
function fixture() {
  const store = new CodemodeStore(); store.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "p", args: { code: "SCRIPT_SOURCE" } });
  for (let i = 0; i < 24; i++) {
    store.event({ type: "tool_execution_start", toolName: "read", toolCallId: `p/${i}`, parentToolCallId: "p", args: { path: `文件-${i}.ts` } });
    store.event({ type: "tool_execution_end", toolName: "read", toolCallId: `p/${i}`, parentToolCallId: "p", isError: i === 6, result: { content: [{ type: "text", text: i === 6 ? "denied\nsecond line" : "SOURCE" }] } });
  }
  store.event({ type: "tool_execution_end", toolName: "codemode", toolCallId: "p", isError: false, result: { content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\nPAYLOAD" }] } });
  return store;
}
test("collapsed tree shows five calls and keeps a later failure visible without rendering hidden bodies", () => {
  const store = fixture();
  const lines = renderCodemodeTree(store.get("p")!, { theme, width: 120, expanded: false });
  const text = lines.join("\n");
  assert.match(text, /Script completed/); assert.match(text, /19 more calls/); assert.match(text, /文件-6.ts.*denied/);
  assert.match(text, /PAYLOAD/); assert.doesNotMatch(text, /SOURCE|SCRIPT_SOURCE|文件-23/);
  assert.ok(lines.every(line => !line.includes("\n")));
});

test("output preview marks a clipped long line even on a wide terminal", () => {
  const store = fixture();
  store.get("p")!.output = "x".repeat(3000);
  const lines = renderCodemodeTree(store.get("p")!, { theme, width: 4096, expanded: false });
  assert.ok(lines.some(line => line === `    ${"x".repeat(2048)}…`));
});

test("tree preserves parent ownership when a sibling starts before a descendant", () => {
  const store = new CodemodeStore();
  store.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "p" });
  for (const [id, parentToolCallId] of [["p/1", "p"], ["p/2", "p"], ["p/1/1", "p/1"]]) store.event({ type: "tool_execution_start", toolName: "read", toolCallId: id, parentToolCallId, args: {} });
  assert.deepEqual(treeCalls(store.get("p")!, 3).map(call => call.id), ["p/1", "p/1/1", "p/2"]);
});

test("tree fits narrow terminals and does not prepare collapsed child bodies", () => {
  const store = fixture(); let prepared = 0;
  for (const width of [0, 1, 24, 40, 80, 120]) for (const expanded of [false, true]) {
    const lines = renderCodemodeTree(store.get("p")!, { theme, width, expanded, child: () => { prepared++; return ["x".repeat(1000)]; } });
    assert.ok(lines.every(line => visibleWidth(line) <= width));
  }
  assert.equal(prepared, 24 * 5);
});

test("expanded Bash uses the native expanded output rather than its three-line preview", () => {
  const store = new CodemodeStore();
  store.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "p" });
  store.event({ type: "tool_execution_start", toolName: "bash", toolCallId: "p/1", parentToolCallId: "p", args: { command: "printf fixture" } });
  store.event({ type: "tool_execution_end", toolName: "bash", toolCallId: "p/1", parentToolCallId: "p", result: { content: [{ type: "text", text: "first\nsecond\nthird\nfourth\nfifth" }] } });
  const presentation = new CodemodePresentation(store, new Map(), codexTools);
  assert.match(presentation.tree(store.get("p")!, theme, 80, true, "/repo", "ctrl+o").join("\n"), /fifth/);
});

test("a child update preserves cached sibling bodies", () => {
  const store = new CodemodeStore();
  store.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "p" });
  for (const id of ["p/1", "p/2"]) store.event({ type: "tool_execution_start", toolName: "custom", toolCallId: id, parentToolCallId: "p", args: {} });
  const presentation = new CodemodePresentation(store, new Map(), codexTools);
  const row = store.get("p")!;
  const sibling = presentation.child(row.calls[0], 80, theme, "/repo");
  const changed = presentation.child(row.calls[1], 80, theme, "/repo");
  store.event({ type: "tool_execution_update", toolName: "custom", toolCallId: "p/2", parentToolCallId: "p", partialResult: { content: [{ type: "text", text: "updated" }] } });
  assert.equal(presentation.child(row.calls[0], 80, theme, "/repo"), sibling);
  assert.notEqual(presentation.child(row.calls[1], 80, theme, "/repo"), changed);
});

test("hot child and inspector renders reuse preparation and observe cache eviction", () => {
  const store = fixture();
  const presentation = new CodemodePresentation(store, new Map(), codexTools);
  const row = store.get("p")!;
  const before = presentation.child(row.calls[0], 80, theme, "/repo");
  assert.equal(presentation.child(row.calls[0], 80, theme, "/repo"), before);
  const state = { tab: "Calls" as const, selected: 0, scroll: 0 };
  const first = presentation.detail(row, state, theme, 80, "/repo");
  assert.equal(presentation.detail(row, { ...state, scroll: 100 }, theme, 80, "/repo"), first);
  const hits = presentation.stats().layouts.hits;
  assert.ok(hits >= 2);
  store.results.clear();
  assert.match(presentation.child(row.calls[0], 80, theme, "/repo").join("\n"), /Raw result unavailable/);
  assert.ok(presentation.stats().layouts.chargedBytes <= presentation.stats().layouts.limitBytes);
});

test("expanded tree reuses cached output and invalidates on result eviction, width, cwd, hints, and diff colors", () => {
  const store = fixture();
  const presentation = new CodemodePresentation(store, new Map(), codexTools);
  const row = store.get("p")!;
  let diffBg = "\x1b[48;5;22m";
  const diffTheme = {
    ...theme,
    getFgAnsi: () => "\x1b[38;5;250m",
    getBgAnsi: (name: string) => name === "toolSuccessBg" ? diffBg : "\x1b[48;5;52m",
  } as unknown as Theme;
  const first = presentation.tree(row, diffTheme, 120, true, "/repo-a", "ctrl+o");
  const hitsBefore = presentation.stats().layouts.hits;
  assert.equal(presentation.tree(row, diffTheme, 120, true, "/repo-a", "ctrl+o"), first);
  assert.equal(presentation.stats().layouts.hits, hitsBefore + 1);
  // Width, cwd, expandHint, and diff background changes must miss the tree cache.
  assert.notEqual(presentation.tree(row, diffTheme, 100, true, "/repo-a", "ctrl+o"), first);
  assert.notEqual(presentation.tree(row, diffTheme, 120, true, "/repo-b", "ctrl+o"), first);
  assert.notEqual(presentation.tree(row, diffTheme, 120, true, "/repo-a", "alt+o"), first);
  diffBg = "\x1b[48;5;28m";
  assert.notEqual(presentation.tree(row, diffTheme, 120, true, "/repo-a", "ctrl+o"), first);
  // Evicting results from another row or clearing ResultCache must invalidate cached expanded trees.
  const beforeEvict = presentation.tree(row, diffTheme, 120, true, "/repo-a", "ctrl+o");
  store.results.delete(row.calls[0]!.id);
  const afterEvict = presentation.tree(row, diffTheme, 120, true, "/repo-a", "ctrl+o");
  assert.notEqual(afterEvict, beforeEvict);
  assert.match(afterEvict.join("\n"), /Raw result unavailable/);
});

test("nested Bash reuses fullOutputError rendering across update-to-end transitions and preserves raw inspector", () => {
  const store = new CodemodeStore();
  store.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "p", args: { code: "await tools.bash({ command: 'seq 1 10' })" } });
  store.event({ type: "tool_execution_start", toolName: "read", toolCallId: "p/0", parentToolCallId: "p", args: { path: "keep.ts" } });
  store.event({ type: "tool_execution_end", toolName: "read", toolCallId: "p/0", parentToolCallId: "p", result: { content: [{ type: "text", text: "sibling-body" }] } });
  store.event({ type: "tool_execution_start", toolName: "bash", toolCallId: "p/1", parentToolCallId: "p", args: { command: "seq 1 10" } });

  const presentation = new CodemodePresentation(store, new Map(), codexTools);
  const row = store.get("p")!;
  const siblingBefore = presentation.child(row.calls[0]!, 100, theme, "/repo");

  // Streaming update carries a saved path first (small payload stays well within ResultCache 32 Ki char budget).
  store.event({
    type: "tool_execution_update",
    toolName: "bash",
    toolCallId: "p/1",
    parentToolCallId: "p",
    partialResult: {
      content: [{ type: "text", text: "tail-live" }],
      details: { truncation: { truncated: true, content: "tail-live" }, fullOutputPath: "/tmp/pi-bash-live.log" },
    },
  });
  assert.equal(store.results.get("p/1")?.complete, true);
  assert.match(presentation.tree(row, theme, 120, true, "/repo", "ctrl+o").join("\n"), /Truncated capture · \/tmp\/pi-bash-live\.log/);

  // Final result transitions to fullOutputError on flush/close failure.
  const footer = "[Showing lines 1-10 of 3000. Could not save the full output: ENOTDIR: not a directory]";
  store.event({
    type: "tool_execution_end",
    toolName: "bash",
    toolCallId: "p/1",
    parentToolCallId: "p",
    isError: false,
    result: {
      content: [{ type: "text", text: `line-a\ntail-final\n\n${footer}` }],
      details: { truncation: { truncated: true, content: "line-a\ntail-final" }, fullOutputError: "ENOTDIR: not a directory" },
    },
  });
  assert.equal(store.results.get("p/1")?.complete, true);
  const tree = presentation.tree(row, theme, 120, true, "/repo", "ctrl+o").join("\n");
  assert.match(tree, /tail-final/);
  assert.match(tree, /Truncated capture · Could not save the full output: ENOTDIR: not a directory/);
  assert.doesNotMatch(tree, /\[Showing lines 1-10 of 3000/);
  assert.doesNotMatch(tree, /pi-bash-live\.log/);
  assert.equal(presentation.child(row.calls[0]!, 100, theme, "/repo"), siblingBefore);

  // Inspector Raw child output keeps the original unstripped child text.
  const detail = presentation.detail(row, { tab: "Calls", selected: 1, scroll: 0 }, theme, 120, "/repo").join("\n");
  assert.match(detail, /Raw child output/);
  assert.match(detail, /\[Showing lines 1-10 of 3000/);
});

test("expanded tree and inspector surface sanitized error for unexecuted pending-namespace /? failures", () => {
  const store = new CodemodeStore();
  store.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "p-err", args: { code: "await tools.down.first();" } });
  store.event({
    type: "tool_execution_end",
    toolName: "codemode",
    toolCallId: "p-err",
    isError: false,
    result: {
      content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\ncaught" }],
      details: {
        calls: [{
          id: "p-err/?",
          name: "down__first",
          args: '{"n":1}',
          status: "error",
          durationMs: 40,
          error: 'Tool "down__first" is not available: down failed to connect',
        }],
      },
    },
  });
  const presentation = new CodemodePresentation(store, new Map(), codexTools);
  const row = store.get("p-err")!;
  const expanded = presentation.tree(row, theme, 120, true, "/repo", "ctrl+o").join("\n");
  assert.match(expanded, /down failed to connect/);
  const detail = presentation.detail(row, { tab: "Calls", selected: 0, scroll: 0 }, theme, 120, "/repo").join("\n");
  assert.match(detail, /Error: Tool "down__first" is not available: down failed to connect/);
});

test("truncated JSON preview redacts credentials in callLabel and parent durationMs updates invalidate cached child/inspector views", () => {
  const store = new CodemodeStore();
  store.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "p-sec", args: { code: "await tools.docs.search({});" } });
  const truncatedArgs = `{"token":"secret-live-token-999","pad":"${"a".repeat(180)}`;
  store.event({
    type: "tool_execution_update",
    toolName: "codemode",
    toolCallId: "p-sec",
    partialResult: {
      details: {
        calls: [{ id: "p-sec/?", name: "docs__search", args: truncatedArgs, status: "running" }],
      },
    },
  });
  const presentation = new CodemodePresentation(store, new Map(), codexTools);
  const row = store.get("p-sec")!;
  const liveTree = presentation.tree(row, theme, 160, false, "/repo", "ctrl+o").join("\n");
  assert.doesNotMatch(liveTree, /secret-live-token-999/);
  assert.match(liveTree, /\[redacted\]/);

  // Promote to real child, finish with 4ms, render (caches 0.0s), then overwrite durationMs with 1680ms via parent snapshot.
  store.event({ type: "tool_execution_start", toolName: "docs__search", toolCallId: "p-sec/1", parentToolCallId: "p-sec", args: { q: "ok" } });
  store.event({
    type: "tool_execution_end",
    toolName: "docs__search",
    toolCallId: "p-sec/1",
    parentToolCallId: "p-sec",
    isError: false,
    durationMs: 4,
    result: { content: [{ type: "text", text: "hit" }] },
  });
  assert.match(presentation.tree(row, theme, 120, true, "/repo", "ctrl+o").join("\n"), /0\.0s/);
  assert.match(presentation.detail(row, { tab: "Calls", selected: 0, scroll: 0 }, theme, 120, "/repo").join("\n"), /0\.0s/);

  store.event({
    type: "tool_execution_update",
    toolName: "codemode",
    toolCallId: "p-sec",
    partialResult: {
      details: {
        calls: [{ id: "p-sec/1", name: "docs__search", args: '{"q":"ok"}', status: "ok", durationMs: 1680 }],
      },
    },
  });
  assert.match(presentation.tree(row, theme, 120, true, "/repo", "ctrl+o").join("\n"), /1\.7s/);
  assert.match(presentation.detail(row, { tab: "Calls", selected: 0, scroll: 0 }, theme, 120, "/repo").join("\n"), /1\.7s/);
});

test("bounds codemode result and layout caches across large call counts and payloads", () => {
  for (const count of [24, 256, 1024]) for (const outputBytes of [1024, 1024 * 1024]) {
    const store = new CodemodeStore();
    const payload = "output\n".repeat(Math.ceil(outputBytes / 7)).slice(0, outputBytes);
    store.event({ type: "tool_execution_start", toolCallId: "p", toolName: "codemode", args: { code: "// workload" } });
    for (let i = 0; i < count; i++) {
      const event = { toolName: "fixture", toolCallId: `p/${i}`, parentToolCallId: "p" };
      store.event({ ...event, type: "tool_execution_start", args: { path: `file-${i}.txt` } });
      store.event({ ...event, type: "tool_execution_end", result: { content: [{ type: "text", text: payload }] } });
    }
    store.event({ type: "tool_execution_end", toolCallId: "p", toolName: "codemode", result: { content: [] } });
    const row = store.latest()!;
    assert.equal(row.calls.length, count);
    let bodyPreparations = 0;
    renderCodemodeTree(row, { theme, width: 120, expanded: false, child: () => { bodyPreparations++; return []; } });
    assert.equal(bodyPreparations, 0);
    const presentation = new CodemodePresentation(store, new Map(), codexTools);
    presentation.tree(row, theme, 120, true, "/fixture", "ctrl+o");
    presentation.tree(row, theme, 120, true, "/fixture", "ctrl+o");
    const state = { tab: "Calls" as const, selected: count - 1, scroll: 0 };
    const detail = presentation.detail(row, state, theme, 80, "/fixture");
    assert.equal(presentation.detail(row, { ...state, scroll: 20 }, theme, 80, "/fixture"), detail);
    assert.ok(store.results.bytes <= store.results.budget);
    assert.ok(presentation.stats().layouts.chargedBytes <= presentation.stats().layouts.limitBytes);
    store.clear();
    presentation.clear();
    assert.equal(store.results.bytes, 0);
    assert.equal(store.size, 0);
    assert.equal(presentation.stats().layouts.chargedBytes, 0);
  }
});
