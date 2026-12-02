import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadAllHighlightLanguages } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/utils/syntax-highlight.js";
import { loadThemeFromPath, setThemeInstance, theme as activeTheme } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { beforeEach, test, vi } from "vitest";
import { initTheme, type ExtensionAPI, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";

import { extractResultText, parseExploreOutput } from "../../../shared/ui/explore-output.js";
import { fitToWidth } from "../../../shared/ui/layout.js";
import { registerCodexGenericToolRenderers } from "../src/tools.js";

vi.mock("../../../shared/ui/explore-output.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../shared/ui/explore-output.js")>();
  return {
    ...actual,
    extractResultText: vi.fn(actual.extractResultText),
    parseExploreOutput: vi.fn(actual.parseExploreOutput),
  };
});

initTheme("dark", false);
const theme = loadThemeFromPath(resolve("extensions/codex-ui/themes/codex-pi.json"), "truecolor");

const WIDTHS = [1, 2, 10, 22, 80, 81, 100, 120] as const;
const PADS = [0, 2] as const;

type ToolName = "grep" | "find" | "ls" | "powershell";
type ResultInput = { content: { type: "text"; text: string }[]; details: unknown };

function resolveRenderers(): (toolName: ToolName) => ToolRenderers {
  let resolver: ((toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined) | undefined;
  registerCodexGenericToolRenderers(
    { registerToolRenderer(fn: typeof resolver) { resolver = fn; } } as unknown as ExtensionAPI,
    () => ({ getKeys: () => ["ctrl+o"] } as never),
  );
  assert.ok(resolver);
  const resolveTool = resolver;
  return (toolName) => {
    const renderer = resolveTool(toolName, () => undefined);
    assert.ok(renderer?.renderCall && renderer.renderResult, `${toolName} renderer`);
    return renderer;
  };
}

const rendererFor = resolveRenderers();

function context(args: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    args,
    state: {},
    lastComponent: undefined as Component | undefined,
    cwd: "/repo",
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded: false,
    showImages: false,
    isError: false,
    toolCallId: "t1",
    outputPad: 0,
    invalidate() {},
    ...overrides,
  };
}

function text(value: string, details?: unknown): ResultInput {
  return { content: [{ type: "text", text: value }], details };
}

/** Lines must fit the width, and a second fitting pass must be a no-op. */
function assertFitted(lines: readonly string[], width: number, label: string): void {
  for (const [index, line] of lines.entries()) {
    assert.ok(visibleWidth(line) <= width, `${label} line ${index} width ${visibleWidth(line)} > ${width}: ${JSON.stringify(stripTerminalSequences(line))}`);
    assert.equal(fitToWidth(line, width), line, `${label} line ${index} changes under a second fit`);
  }
}

const LONG_CJK = "这是一个很长的中文行，用来测试宽字符在窄终端里的截断与换行行为是否正确无误";

const exploreCases: {
  name: string;
  tool: Exclude<ToolName, "powershell">;
  args: Record<string, unknown>;
  result: ResultInput;
  isError?: boolean;
}[] = [
  {
    name: "grep context=0 with colon filenames",
    tool: "grep",
    args: { pattern: "foo", path: "src", context: 0 },
    result: text("src/a.ts:12:const foo = 1\nsrc/b:c.ts:3:foo: bar: baz\nC:/win/path.ts:9:foo()"),
  },
  {
    name: "grep context>0",
    tool: "grep",
    args: { pattern: "match", path: "src", context: 1 },
    result: text("src/a.ts-11-before line\nsrc/a.ts:12:match line\nsrc/a.ts-13-after line\n--\nsrc/b:c.ts-1-x\nsrc/b:c.ts:2:match: here"),
  },
  {
    name: "grep truncation notice",
    tool: "grep",
    args: { pattern: "x", path: "." },
    result: text(
      "a.ts:1:x\nb.ts:2:x\n\n[100 matches limit reached. Use limit=200 for more, or refine pattern]",
      { matchLimitReached: 100 },
    ),
  },
  {
    name: "grep CJK",
    tool: "grep",
    args: { pattern: "中文", path: "文档" },
    result: text(`文档/说明.md:1:${LONG_CJK}\n文档/表情.md:2:emoji 🚀🚀🚀 ${LONG_CJK}`),
  },
  { name: "grep empty sentinel", tool: "grep", args: { pattern: "zzz" }, result: text("No matches found") },
  { name: "grep blank output", tool: "grep", args: { pattern: "zzz" }, result: text("") },
  {
    name: "find with CJK and truncation",
    tool: "find",
    args: { pattern: "*.ts", path: "src" },
    result: text(
      `src/a.ts\nsrc/中文目录/${LONG_CJK}.ts\n\n[1000 results limit reached. Use limit=2000 for more]`,
      { resultLimitReached: 1000 },
    ),
  },
  { name: "find empty sentinel", tool: "find", args: { pattern: "*.zz" }, result: text("No files found matching pattern") },
  {
    name: "ls with CJK and entry limit",
    tool: "ls",
    args: { path: "shared/ui" },
    result: text(`a/\nb.ts\n${LONG_CJK}.md\n\n[500 entries limit reached. Use limit=1000 for more]`, { entryLimitReached: 500 }),
  },
  { name: "ls empty sentinel", tool: "ls", args: { path: "empty" }, result: text("(empty directory)") },
  {
    name: "grep error",
    tool: "grep",
    args: { pattern: "x" },
    result: text(`Access denied: ${LONG_CJK}\nsecond line: details`),
    isError: true,
  },
  { name: "find error without text", tool: "find", args: { pattern: "x" }, result: text(""), isError: true },
  { name: "ls interrupted", tool: "ls", args: { path: "." }, result: text("Operation aborted"), isError: true },
];

const powershellCases: { name: string; result: ResultInput; isPartial?: boolean }[] = [
  { name: "multi-line output", result: text("l1\nl2\n\nl3\nl4\nl5") },
  { name: "single line", result: text("only line") },
  { name: "CJK output", result: text(`${LONG_CJK}\n第二行：🚀 ${LONG_CJK}\r\n第三行\n第四行`) },
  { name: "blank-only output", result: text("\n  \n") },
  { name: "no output", result: text("") },
  { name: "partial no output", result: text(""), isPartial: true },
  { name: "partial streaming", result: text("streaming 1\nstreaming 2"), isPartial: true },
];

beforeEach(() => {
  vi.mocked(parseExploreOutput).mockClear();
  vi.mocked(extractResultText).mockClear();
});

test("explore call and result rows fit every width with stable output across resize", () => {
  for (const pad of PADS) {
    for (const item of exploreCases) {
      const renderer = rendererFor(item.tool);
      const ctx = context(item.args, { isError: Boolean(item.isError), outputPad: pad });
      for (const width of WIDTHS) {
        const call = renderer.renderCall!(item.args, theme, ctx as never).render(width);
        assertFitted(call, width, `${item.name} call pad=${pad} width=${width}`);
        assert.ok(call.length === 2);
      }
      for (const expanded of [false, true]) {
        const label = `${item.name} pad=${pad} expanded=${expanded}`;
        const resized = renderer.renderResult!(item.result, { expanded, isPartial: false }, theme, ctx as never);
        for (const width of WIDTHS) {
          const fresh = renderer.renderResult!(item.result, { expanded, isPartial: false }, theme, ctx as never).render(width);
          assertFitted(fresh, width, `${label} width=${width}`);
          assert.deepEqual(resized.render(width), fresh, `${label} resize to ${width}`);
        }
      }
      const partial = renderer.renderResult!(item.result, { expanded: true, isPartial: true }, theme, ctx as never);
      assert.deepEqual(partial.render(80), [], `${item.name} partial result stays hidden`);
    }
  }
});

test("explore results keep Codex summaries, notices, and colon-safe expanded bodies", () => {
  const grep = rendererFor("grep");
  const render = (item: (typeof exploreCases)[number], expanded: boolean, width = 120) => grep
    .renderResult!(item.result, { expanded, isPartial: false }, theme, context(item.args, { isError: Boolean(item.isError) }) as never)
    .render(width)
    .map(stripTerminalSequences);
  const byName = (name: string) => exploreCases.find(item => item.name === name)!;

  assert.deepEqual(render(byName("grep context=0 with colon filenames"), false), ["    3 matches (ctrl+o to expand)"]);
  assert.deepEqual(render(byName("grep context=0 with colon filenames"), true), [
    "    src/a.ts:12:const foo = 1",
    "    src/b:c.ts:3:foo: bar: baz",
    "    C:/win/path.ts:9:foo()",
  ]);
  assert.match(render(byName("grep context>0"), false)[0]!, /^ {4}5 lines \(ctrl\+o to expand\)$/u);
  assert.deepEqual(render(byName("grep truncation notice"), false), [
    "    2 matches (ctrl+o to expand)",
    "    [100 matches limit reached. Use limit=200 for more, or refine pattern]",
  ]);
  const narrowNotice = render(byName("grep truncation notice"), true, 22);
  assert.deepEqual(narrowNotice.slice(0, 2), ["    a.ts:1:x", "    b.ts:2:x"]);
  assert.ok(narrowNotice.length > 3, "notice wraps at narrow width");
  assert.deepEqual(render(byName("grep empty sentinel"), true), ["    No matches found"]);
  assert.deepEqual(render(byName("grep blank output"), false), []);
  assert.deepEqual(render(byName("grep error"), false, 22).map(line => visibleWidth(line) <= 22), [true]);
  assert.match(render(byName("grep error"), false, 22)[0]!, /^ {4}Access denied: 这.*…$/u);
});

test("powershell call and result rows fit every width with stable output across resize", () => {
  const ps = rendererFor("powershell");
  const commands = ["Get-ChildItem -Path C:\\Users -Recurse | Where-Object { $_.Length -gt 1MB }", `Write-Output "${LONG_CJK}"`];
  for (const pad of PADS) {
    for (const command of commands) {
      for (const state of [{ isPartial: true, executionStarted: false }, { isPartial: false }, { isPartial: false, isError: true }]) {
        const ctx = context({ command }, { ...state, outputPad: pad });
        const resized = ps.renderCall!({ command }, theme, ctx as never);
        for (const width of WIDTHS) {
          const fresh = ps.renderCall!({ command }, theme, ctx as never).render(width);
          assertFitted(fresh, width, `ps call pad=${pad} width=${width}`);
          assert.equal(fresh.length, 1);
          assert.deepEqual(resized.render(width), fresh);
        }
      }
    }
    for (const item of powershellCases) {
      for (const expanded of [false, true]) {
        const label = `ps ${item.name} pad=${pad} expanded=${expanded}`;
        const ctx = context({ command: "Get-Date" }, { outputPad: pad });
        const options = { expanded, isPartial: Boolean(item.isPartial) };
        const resized = ps.renderResult!(item.result, options, theme, ctx as never);
        for (const width of WIDTHS) {
          const fresh = ps.renderResult!(item.result, options, theme, ctx as never).render(width);
          assertFitted(fresh, width, `${label} width=${width}`);
          assert.deepEqual(resized.render(width), fresh, `${label} resize to ${width}`);
        }
      }
    }
  }

  const plain = (item: string, expanded: boolean, width = 80) => ps
    .renderResult!(text(item), { expanded, isPartial: false }, theme, context({ command: "x" }) as never)
    .render(width)
    .map(stripTerminalSequences);
  assert.deepEqual(plain("l1\nl2\n\nl3\nl4\nl5", false), ["  └ l3", "    l4", "    l5", "    … +2 earlier lines (ctrl+o to expand)"]);
  assert.deepEqual(plain("l1\nl2\n\nl3", true), ["  └ l1", "    l2", "    ", "    l3"]);
  assert.deepEqual(plain("", false), ["  └ (no output)"]);
  assert.deepEqual(plain("l1\nl2", false, 5), ["l1", "l2"]);
});

test("resizing expanded grep and powershell rows reuses parsed output", () => {
  const grepCase = exploreCases.find(item => item.name === "grep context>0")!;
  const grep = rendererFor("grep").renderResult!(
    grepCase.result,
    { expanded: true, isPartial: false },
    theme,
    context(grepCase.args, { outputPad: 2 }) as never,
  );
  assert.equal(vi.mocked(parseExploreOutput).mock.calls.length, 1);
  assert.equal(vi.mocked(extractResultText).mock.calls.length, 1);
  const grepFrames = [120, 100, 80, 120].map(width => grep.render(width));
  assert.equal(vi.mocked(parseExploreOutput).mock.calls.length, 1, "grep resize must not re-parse output");
  assert.equal(vi.mocked(extractResultText).mock.calls.length, 1, "grep resize must not re-extract output");
  assert.deepEqual(grepFrames[3], grepFrames[0]);
  for (const [index, width] of [120, 100, 80].entries()) {
    assertFitted(grepFrames[index]!, width, `grep resize ${width}`);
    assert.ok(grepFrames[index]!.length > 0);
  }

  vi.mocked(extractResultText).mockClear();
  const psResult = text(`${LONG_CJK}\nline two\n\nline four ${"x".repeat(180)}`);
  const ps = rendererFor("powershell").renderResult!(
    psResult,
    { expanded: true, isPartial: false },
    theme,
    context({ command: "Get-Date" }, { outputPad: 2 }) as never,
  );
  assert.equal(vi.mocked(extractResultText).mock.calls.length, 1);
  const psFrames = [120, 100, 80, 120].map(width => ps.render(width));
  assert.equal(vi.mocked(extractResultText).mock.calls.length, 1, "powershell resize must not re-extract output");
  assert.deepEqual(psFrames[3], psFrames[0]);
  for (const [index, width] of [120, 100, 80].entries()) {
    assertFitted(psFrames[index]!, width, `powershell resize ${width}`);
  }
  assert.ok(psFrames[2]!.length > psFrames[0]!.length, "narrower width wraps into more rows");
});

test("mounted PowerShell call refreshes when the host replaces one syntax color", async () => {
  await loadAllHighlightLanguages();
  const directory = mkdtempSync(join(tmpdir(), "powershell-theme-"));
  const file = join(directory, "theme.json");
  const palette = JSON.parse(readFileSync("extensions/codex-ui/themes/codex-pi.json", "utf8"));
  const renderCall = rendererFor("powershell").renderCall!;
  const args = { command: 'if ($true) { Write-Output "hello" }' };
  const ctx = context(args);
  function recolor(color: string) {
    palette.colors.syntaxKeyword = color;
    writeFileSync(file, JSON.stringify(palette));
    setThemeInstance(loadThemeFromPath(file, "truecolor"));
  }
  try {
    recolor("#ff0000");
    const mounted = renderCall(args, activeTheme, ctx as never);
    assert.ok(mounted.render(80)[0]!.includes("38;2;255;0;0mif"));
    recolor("#00ff00");
    const refreshed = renderCall(args, activeTheme, { ...ctx, lastComponent: mounted } as never);
    assert.equal(refreshed, mounted);
    const expected = renderCall(args, activeTheme, ctx as never).render(80);
    assert.ok(expected[0]!.includes("38;2;0;255;0mif"));
    assert.deepEqual(mounted.render(80), expected);
  } finally {
    initTheme("dark", false);
    rmSync(directory, { recursive: true, force: true });
  }
});
