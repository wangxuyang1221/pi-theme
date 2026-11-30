import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, test } from "vitest";
import {
  AssistantMessageComponent,
  getSelectListTheme,
  initTheme,
  ToolExecutionComponent,
  type ExtensionAPI,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { TestKeybindingsManager } from "../../../test-support/keybindings.js";
import {
  composerSurfaceBgAnsi,
  diffBgAnsi,
  paintMaxEffortPrompt,
  shimmerBullet,
  softenStatusLineRgb,
  summaryShimmer,
} from "../src/codex-palette.js";
import { CodexEditor, CodexFooter } from "../src/components.js";
import { formatCodexMarkdown } from "../src/markdown.js";
import { registerCodexGenericToolRenderers } from "../src/tools.js";

const themeModule = await import(
  pathToFileURL(resolve("node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js")).href
) as { loadThemeFromPath: (path: string, colorMode: "truecolor" | "256color") => Theme };

const originalNoColor = process.env.NO_COLOR;
const originalReduced = process.env.CODEX_REDUCED_MOTION;
const originalGenericReduced = process.env.REDUCED_MOTION;

beforeEach(() => {
  delete process.env.NO_COLOR;
  delete process.env.CODEX_REDUCED_MOTION;
  delete process.env.REDUCED_MOTION;
});

afterEach(() => {
  if (originalNoColor === undefined) delete process.env.NO_COLOR;
  else process.env.NO_COLOR = originalNoColor;
  if (originalReduced === undefined) delete process.env.CODEX_REDUCED_MOTION;
  else process.env.CODEX_REDUCED_MOTION = originalReduced;
  if (originalGenericReduced === undefined) delete process.env.REDUCED_MOTION;
  else process.env.REDUCED_MOTION = originalGenericReduced;
});

function loadCodexTheme(mode: "truecolor" | "256color" = "truecolor"): Theme {
  return themeModule.loadThemeFromPath(resolve("extensions/codex-ui/themes/codex-pi.json"), mode);
}

test("codex-palette computes exact softened Catppuccin status-line colors and composer surfaces", () => {
  assert.deepEqual(softenStatusLineRgb([249, 226, 175]), [246, 226, 183]);
  assert.deepEqual(softenStatusLineRgb([166, 227, 161]), [171, 223, 167]);
  assert.deepEqual(softenStatusLineRgb([137, 180, 250]), [143, 179, 239]);
  assert.deepEqual(softenStatusLineRgb([250, 179, 135]), [242, 181, 144]);

  const darkTheme = loadCodexTheme("truecolor");
  assert.equal(composerSurfaceBgAnsi(darkTheme), "\x1b[48;2;51;51;54m");
  assert.equal(diffBgAnsi(loadCodexTheme("256color"), "added"), "\x1b[48;5;22m");
  assert.equal(diffBgAnsi(loadCodexTheme("256color"), "removed"), "\x1b[48;5;52m");

  const lightTheme = Object.create(darkTheme, {
    appearance: { value: "light" },
    getColorMode: { value: () => "truecolor" },
  }) as Theme;
  assert.equal(composerSurfaceBgAnsi(lightTheme), "\x1b[48;2;244;244;244m");
  assert.ok(paintMaxEffortPrompt(lightTheme).includes("38;2;176;98;0m"));

  process.env.NO_COLOR = "1";
  assert.equal(composerSurfaceBgAnsi(darkTheme), "");
  assert.equal(diffBgAnsi(darkTheme, "added"), "");
});

test("shimmerBullet and summaryShimmer honor truecolor, 256color, reduced motion, RTL, and NO_COLOR", () => {
  const truecolor = loadCodexTheme("truecolor");
  const color256 = loadCodexTheme("256color");

  const bullet0 = shimmerBullet(0, truecolor, false, true);
  const bulletPeak = shimmerBullet(1000, truecolor, false, true);
  assert.ok(bullet0 && bulletPeak && bullet0 !== bulletPeak);
  assert.equal(stripTerminalSequences(bullet0), "•");
  assert.equal(shimmerBullet(0, truecolor, true, true), null);

  assert.equal(stripTerminalSequences(shimmerBullet(0, color256, false, true) ?? ""), "•");
  assert.equal(stripTerminalSequences(shimmerBullet(600, color256, false, true) ?? ""), "◦");

  const beforeDelay = summaryShimmer("Working", 500, truecolor, false);
  const midSweep = summaryShimmer("Working", 1100, truecolor, false);
  assert.notEqual(beforeDelay, midSweep);
  assert.equal(stripTerminalSequences(midSweep), "Working");
  assert.equal(summaryShimmer("Working", 1100, truecolor, true), truecolor.fg("text", "Working"));
  assert.equal(summaryShimmer("Working", 1100, color256, false), color256.fg("dim", "Working"));
  assert.equal(summaryShimmer("مرحبا", 1100, truecolor, false), truecolor.fg("dim", "مرحبا"));
});

test("CodexEditor uses gold prompt and software cursor only on max thinking level and soft red bash prompt preserving literal !", () => {
  initTheme("dark", false);
  const codexTheme = loadCodexTheme("truecolor");
  let thinkingLevel = "medium";
  let showHardwareCursor = false;
  const bashEvents: boolean[] = [];
  const editor = new CodexEditor(
    {
      terminal: { rows: 40, columns: 80 },
      requestRender() {},
      getShowHardwareCursor: () => showHardwareCursor,
    } as unknown as TUI,
    { borderColor: text => text, selectList: getSelectListTheme() },
    new TestKeybindingsManager(),
    () => codexTheme,
    undefined,
    (mode) => bashEvents.push(mode),
    { getThinkingLevel: () => thinkingLevel },
  );
  editor.focused = true;

  const goldAnsi = codexTheme.getFgAnsi("thinkingMax");
  const extractFakeCursor = (line: string) => line.match(/\x1b_pi:fc\x07([\s\S]*?)\x1b_pi:\/fc\x07/)?.[1] ?? "";

  // Empty placeholder cursor turns gold on max while preserving CURSOR_MARKER adjacency.
  const emptyMedium = editor.render(60)[1]!;
  assert.ok(!extractFakeCursor(emptyMedium).includes(goldAnsi), "medium placeholder cursor must not be gold");

  thinkingLevel = "max";
  const emptyMax = editor.render(60)[1]!;
  assert.ok(emptyMax.includes("\x1b_pi:c\x07\x1b_pi:fc\x07"), "CURSOR_MARKER must stay adjacent to FAKE_CURSOR_START");
  assert.ok(extractFakeCursor(emptyMax).includes(goldAnsi), "max placeholder cursor must be gold");
  assert.equal(stripTerminalSequences(extractFakeCursor(emptyMax)), "A", "max placeholder cursor must preserve glyph A");

  // Non-empty single-line and multi-line drafts tint software cursor only on max.
  thinkingLevel = "medium";
  editor.setText("hello");
  const mediumRow = editor.render(60)[1]!;
  thinkingLevel = "xhigh";
  const xhighRow = editor.render(60)[1]!;
  assert.equal(xhighRow, mediumRow, "xhigh must keep standard prompt and cursor color");

  thinkingLevel = "max";
  const maxRow = editor.render(60)[1]!;
  assert.notEqual(maxRow, mediumRow, "max thinking level must use gold prompt and cursor");
  assert.ok(maxRow.includes(codexTheme.fg("thinkingMax", "›")));
  assert.ok(extractFakeCursor(maxRow).includes(goldAnsi), "max software cursor must be gold");

  editor.setText("line1\nline2");
  const multiMax = editor.render(60);
  assert.ok(extractFakeCursor(multiMax[2]!).includes(goldAnsi), "max software cursor must tint on wrapped/second line");

  // Hardware cursor mode skips software cursor tinting so text under the terminal cursor stays untinted.
  showHardwareCursor = true;
  const hwMax = editor.render(60);
  assert.ok(hwMax[1]!.includes(codexTheme.fg("thinkingMax", "›")), "hardware cursor mode still keeps gold prompt");
  assert.ok(!extractFakeCursor(hwMax[2]!).includes(goldAnsi), "hardware cursor mode must not tint fake cursor");
  showHardwareCursor = false;

  // NO_COLOR skips gold cursor tinting.
  process.env.NO_COLOR = "1";
  try {
    const noColorMax = editor.render(60);
    assert.ok(!extractFakeCursor(noColorMax[2]!).includes(goldAnsi), "NO_COLOR must skip gold cursor tint");
  } finally {
    delete process.env.NO_COLOR;
  }

  // Bash mode overrides max prompt and cursor tint, using soft coral red (#f2877e).
  editor.setText("!git status");
  assert.deepEqual(bashEvents, [true]);
  const bashRow = editor.render(60)[1]!;
  assert.ok(bashRow.includes(codexTheme.fg("bashMode", "›")));
  assert.ok(bashRow.includes("38;2;242;135;126m"), "bashMode prompt must use soft coral red #f2877e");
  assert.ok(!extractFakeCursor(bashRow).includes(goldAnsi), "bash mode must not tint cursor gold");
  assert.ok(stripTerminalSequences(bashRow).includes("› !git status"));

  editor.setText("normal again");
  assert.deepEqual(bashEvents, [true, false]);
});

test("CodexFooter coordinates Shell mode and 12-col rate slot cleanly across 32, 40, and 100 columns", () => {
  const codexTheme = loadCodexTheme("truecolor");
  let bashMode = true;
  let rate: string | undefined;

  const footer = new CodexFooter({
    cwd: "/Users/pi/Code/app",
    home: "/Users/pi",
    getModelId: () => "gpt-5.4",
    getThinkingLevel: () => "medium",
    getContextUsage: () => ({ percent: 20 }),
    getBranch: () => "main",
    getExtensionStatuses: () => new Map(),
    getRate: () => rate,
    isBashMode: () => bashMode,
    getTheme: () => codexTheme,
  });

  // Wide idle with Shell mode: right-aligned on row 1.
  const wideIdle = footer.render(100);
  assert.equal(wideIdle.length, 1);
  assert.ok(stripTerminalSequences(wideIdle[0]!).endsWith("Shell mode "));
  assert.ok(wideIdle[0]!.includes(codexTheme.fg("bashMode", "Shell mode")));

  // Narrow idle with Shell mode: spills cleanly to passive row 2 without truncating model/context.
  for (const width of [32, 40]) {
    const narrow = footer.render(width);
    assert.equal(narrow.length, 2, `width=${width}`);
    assert.ok(stripTerminalSequences(narrow[1]!).includes("Shell mode"));
    assert.ok(narrow.every(line => visibleWidth(line) <= width));
  }

  // Active turn with rate slot + Shell mode: rate keeps row 1 right edge, Shell mode moves to row 2.
  rate = "≈92 t/s";
  for (const width of [32, 40, 100]) {
    const active = footer.render(width);
    assert.equal(active.length, 2, `width=${width}`);
    assert.ok(stripTerminalSequences(active[0]!).includes("≈92 t/s"));
    assert.ok(stripTerminalSequences(active[1]!).includes("Shell mode"));
    assert.ok(active.every(line => visibleWidth(line) <= width));
  }

  bashMode = false;
  assert.equal(footer.render(100).length, 1);

  // Exact 12-col slot keeps leading alignment padding and trailing space intact (no trim shift to col 0).
  rate = "≈134 t/s";
  const exactSlot = footer.render(12);
  assert.equal(exactSlot.length, 1);
  assert.equal(stripTerminalSequences(exactSlot[0]!), "   ≈134 t/s ");
});

test("registerCodexGenericToolRenderers styles grep, find, ls, and powershell in Codex v0.172.0 layout", () => {
  const codexTheme = loadCodexTheme("truecolor");
  type ToolRendererResolver = (toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined;
  let resolver: ToolRendererResolver | undefined;
  registerCodexGenericToolRenderers(
    {
      registerToolRenderer(fn: ToolRendererResolver) {
        resolver = fn;
      },
    } as unknown as ExtensionAPI,
    () => ({ getKeys: () => ["ctrl+o"] } as never),
  );
  assert.ok(resolver);
  const resolveTool: ToolRendererResolver = resolver;

  const fallbackSentinel = { renderShell: "default" } as ToolRenderers;
  assert.equal(resolveTool("custom_other", () => fallbackSentinel), fallbackSentinel);

  const baseCtx = {
    args: {},
    state: {},
    lastComponent: undefined,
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
  };

  for (const [toolName, args, expectedDetail] of [
    ["grep", { pattern: "TODO", path: "src" }, "  └ Search TODO in src"],
    ["find", { pattern: "*.ts", path: "extensions" }, "  └ Search *.ts in extensions"],
    ["ls", { path: "shared/ui" }, "  └ List shared/ui"],
  ] as const) {
    const renderer = resolveTool(toolName, () => undefined);
    assert.ok(renderer?.renderCall && renderer.renderResult);
    const callLines = renderer.renderCall(args, codexTheme, { ...baseCtx, args } as never)
      .render(80).map(stripTerminalSequences);
    assert.deepEqual(callLines, ["• Explored", expectedDetail]);

    const resCollapsed = renderer.renderResult(
      { content: [{ type: "text", text: "a\nb\nc" }], details: undefined },
      { expanded: false, isPartial: false },
      codexTheme,
      { ...baseCtx, args } as never,
    ).render(80).map(stripTerminalSequences);
    assert.equal(resCollapsed.length, 1);
    assert.match(resCollapsed[0]!, /3 (?:matches|files|entries) \(ctrl\+o to expand\)/u);

    const resError = renderer.renderResult(
      { content: [{ type: "text", text: "Access denied" }], details: undefined },
      { expanded: false, isPartial: false },
      codexTheme,
      { ...baseCtx, args, isError: true } as never,
    ).render(80).map(stripTerminalSequences);
    assert.deepEqual(resError, ["    Access denied"]);
  }

  const ps = resolveTool("powershell", () => undefined);
  assert.ok(ps?.renderCall && ps.renderResult);
  const psCall = ps.renderCall({ command: "Get-ChildItem" }, codexTheme, { ...baseCtx, args: { command: "Get-ChildItem" } } as never)
    .render(80).map(stripTerminalSequences);
  assert.deepEqual(psCall, ["• Ran Get-ChildItem"]);
  const psRes = ps.renderResult(
    { content: [{ type: "text", text: "l1\nl2\nl3\nl4\nl5" }], details: undefined },
    { expanded: false, isPartial: false },
    codexTheme,
    baseCtx as never,
  ).render(80).map(stripTerminalSequences);
  assert.deepEqual(psRes, ["  └ l3", "    l4", "    l5", "    … +2 earlier lines (ctrl+o to expand)"]);

  // S1: Session history replay via real ToolExecutionComponent calls updateResult() without setArgsComplete().
  initTheme("dark", false);
  for (const [toolName, args, okHeading, errHeading] of [
    ["grep", { pattern: "foo", path: "src" }, "• Explored", "• Explored"],
    ["powershell", { command: "Get-Date" }, "• Ran Get-Date", "• Failed Get-Date"],
  ] as const) {
    const toolRenderer = resolveTool(toolName, () => undefined)!;
    for (const isError of [false, true]) {
      const row = new ToolExecutionComponent(
        toolName,
        `replay-${toolName}-${isError}`,
        args,
        { showImages: false },
        { name: toolName, label: toolName, description: toolName, parameters: {} as never, execute: async () => ({ content: [], details: undefined }), ...toolRenderer },
        { requestRender() {} } as never,
        "/repo",
      );
      row.updateResult({ content: [{ type: "text", text: isError ? "boom" : "src/a.ts:1: foo" }], isError, details: undefined });
      const rendered = row.render(80).map(stripTerminalSequences).join("\n");
      assert.ok(rendered.includes(isError ? errHeading : okHeading), `${toolName} isError=${isError}: ${rendered}`);
      assert.ok(!rendered.includes("• Exploring") && !rendered.includes("• Running"), rendered);
    }
  }

  // S2: Host empty sentinels, grep context lines, and truncation notices do not inflate counts.
  for (const [toolName, sentinel] of [
    ["grep", "No matches found"],
    ["find", "No files found matching pattern"],
    ["ls", "(empty directory)"],
  ] as const) {
    const renderer = resolveTool(toolName, () => undefined)!;
    const out = renderer.renderResult!(
      { content: [{ type: "text", text: sentinel }], details: undefined },
      { expanded: false, isPartial: false },
      codexTheme,
      baseCtx as never,
    ).render(80).map(stripTerminalSequences);
    assert.deepEqual(out, [`    ${sentinel}`]);
  }
  const grepRenderer = resolveTool("grep", () => undefined)!;
  const grepWithCtx = grepRenderer.renderResult!(
    {
      content: [{ type: "text", text: "build.log-1- src/a.ts:42: warning\na.ts:2: target\na.ts-3- after\n\n[1 matches limit reached. Use limit=2 for more]" }],
      details: { matchLimitReached: 1 },
    },
    { expanded: false, isPartial: false },
    codexTheme,
    { ...baseCtx, args: { pattern: "target", context: 1 } } as never,
  ).render(80).map(stripTerminalSequences);
  assert.equal(grepWithCtx[0], "    3 lines (ctrl+o to expand)");
  assert.ok(grepWithCtx.join("\n").includes("[1 matches limit reached."));

  const grepHyphenFileWithCtx = grepRenderer.renderResult!(
    {
      content: [{ type: "text", text: "chapter-1- notes.md:7: target" }],
      details: undefined,
    },
    { expanded: false, isPartial: false },
    codexTheme,
    { ...baseCtx, args: { pattern: "target", context: 1 } } as never,
  ).render(80).map(stripTerminalSequences);
  assert.deepEqual(grepHyphenFileWithCtx, ["    1 line (ctrl+o to expand)"]);

  const grepHyphenFile = grepRenderer.renderResult!(
    {
      content: [{ type: "text", text: "chapter-1- notes.md:7: target" }],
      details: undefined,
    },
    { expanded: false, isPartial: false },
    codexTheme,
    { ...baseCtx, args: { pattern: "target" } } as never,
  ).render(80).map(stripTerminalSequences);
  assert.deepEqual(grepHyphenFile, ["    1 match (ctrl+o to expand)"]);

  // S3: Expanded ls/grep/powershell preserve all lines, blank lines, indentation, and multi-line errors.
  const lsRenderer = resolveTool("ls", () => undefined)!;
  const fiftyEntries = Array.from({ length: 50 }, (_, i) => `entry-${i + 1}.txt`).join("\n");
  const lsExpanded = lsRenderer.renderResult!(
    { content: [{ type: "text", text: fiftyEntries }], details: undefined },
    { expanded: true, isPartial: false },
    codexTheme,
    baseCtx as never,
  ).render(40).map(stripTerminalSequences).join("\n");
  assert.ok(lsExpanded.includes("entry-50.txt"));
  assert.ok(!lsExpanded.includes("more"));

  const lsMultiErr = lsRenderer.renderResult!(
    { content: [{ type: "text", text: "Access denied\n  detail line 2" }], details: undefined },
    { expanded: true, isPartial: false },
    codexTheme,
    { ...baseCtx, isError: true } as never,
  ).render(80).map(stripTerminalSequences);
  assert.deepEqual(lsMultiErr, ["    Access denied", "      detail line 2"]);

  const psStructured = ps.renderResult(
    { content: [{ type: "text", text: "Name\n\n  Value" }], details: undefined },
    { expanded: true, isPartial: false },
    codexTheme,
    baseCtx as never,
  ).render(80).map(stripTerminalSequences);
  assert.deepEqual(psStructured, ["  └ Name", "    ", "      Value"]);

  const psBlankLines = ps.renderResult(
    { content: [{ type: "text", text: "\r\n\r\n" }], details: undefined },
    { expanded: true, isPartial: false },
    codexTheme,
    baseCtx as never,
  ).render(80).map(stripTerminalSequences);
  assert.deepEqual(psBlankLines, ["  └ ", "    ", "    "]);
  assert.ok(!psBlankLines.join("\n").includes("(no output)"));

  const longPs = "token-".repeat(15) + "TAIL-OK";
  const psExpanded = ps.renderResult(
    { content: [{ type: "text", text: longPs }], details: undefined },
    { expanded: true, isPartial: false },
    codexTheme,
    baseCtx as never,
  ).render(40).map(stripTerminalSequences);
  assert.ok(psExpanded.length > 1);
  assert.ok(psExpanded.every(line => visibleWidth(line) <= 40));
  assert.ok(psExpanded.join("").includes("TAIL-OK"));

  // S4: PowerShell streams partial output when present and only renders (no output) when settled empty.
  const psPartialOut = ps.renderResult(
    { content: [{ type: "text", text: "step 1\nstep 2" }], details: undefined },
    { expanded: false, isPartial: true },
    codexTheme,
    baseCtx as never,
  ).render(80).map(stripTerminalSequences);
  assert.deepEqual(psPartialOut, ["  └ step 1", "    step 2"]);
  const psPartialEmpty = ps.renderResult(
    { content: [{ type: "text", text: "" }], details: undefined },
    { expanded: false, isPartial: true },
    codexTheme,
    baseCtx as never,
  ).render(80);
  assert.deepEqual(psPartialEmpty, []);
});

test("formatCodexMarkdown preserves leading link reference definitions including escaped brackets and multiline labels", () => {
  initTheme("dark", false);
  for (const [source, expectedLink] of [
    ["[docs]: https://pi.dev\n\nSee [docs].", "https://pi.dev"],
    ["[a\\]b]: /docs\n\nSee [a\\]b].", "/docs"],
    ["[multi\nline]: https://pi.dev/ref\n\nSee [multi\nline].", "https://pi.dev/ref"],
    ["  \n[docs]: /target\n\nSee [docs].", "/target"],
  ] as const) {
    const trimmed = source.replace(/^(?:[ \t]*\r?\n)+/u, "");
    assert.equal(formatCodexMarkdown(source, { messageType: "assistant" }), trimmed);
    assert.equal(formatCodexMarkdown(source, { messageType: "assistant-thinking" }), trimmed);
    assert.equal(formatCodexMarkdown(source, { messageType: "user" }), `›\n\n${trimmed}`);

    const msg = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: source }],
      api: "openai-responses" as const,
      provider: "fixture",
      model: "fixture",
      stopReason: "stop" as const,
      timestamp: 1,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const component = new AssistantMessageComponent(msg, false, undefined, "", 0, [formatCodexMarkdown as never]);
    const plain = component.render(80).map(stripTerminalSequences).join("\n");
    assert.ok(plain.includes(expectedLink), plain);
    assert.ok(!plain.includes("]: "), `reference definition must be parsed, not printed literally:\n${plain}`);
  }
});
