import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "vitest";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import { getThemeByName, loadThemeFromPath, theme as globalThemeProxy } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import type { BashGroup, BashMember } from "../../../shared/ui/bash-groups.js";
import type { DisplayDiffLine } from "../../../shared/ui/native-tools.js";
import type { ReadMember } from "../../../shared/ui/read-groups.js";
import { ToolRenderCache } from "../../../shared/ui/render-cache.js";
import { withEnv } from "../../../test-support/env.js";
import { TestKeybindingsManager } from "../../../test-support/keybindings.js";
import { hasStreamingBashCaches, renderBashGroup } from "../src/bash-group-layout.js";
import { composerSurfaceBgAnsi, paintSoftenedToken, shimmerBullet, summaryShimmer } from "../src/codex-palette.js";
import { CodexEditor, CodexHeader } from "../src/components.js";
import { CodexFooter } from "../src/footer.js";
import { renderReadGroup } from "../src/read-group-layout.js";
import { codexTools, renderDisplayDiff } from "../src/tools.js";
import { Working, WorkingActivity } from "../src/working.js";

initTheme("dark", false);
const darkTheme = getThemeByName("dark")!;
const lightTheme = getThemeByName("light")!;
const codexTheme = loadThemeFromPath(resolve("extensions/codex-ui/themes/codex-pi.json"), "truecolor");

function stubTui(rows = 40): TUI {
  return {
    terminal: { rows, columns: 120 },
    requestRender() {},
    getShowHardwareCursor: () => false,
  } as unknown as TUI;
}

const editorTheme: EditorTheme = {
  borderColor: (s) => s,
  selectList: {
    selectedPrefix: (s) => s,
    selectedText: (s) => s,
    description: (s) => s,
    scrollInfo: (s) => s,
    noMatch: (s) => s,
  },
};

test("Working caches identical frames outside active shimmer sweep and invalidates inside sweep or on env/theme toggles", () => {
  let now = 100;
  let currentTheme: Theme = codexTheme;
  const activity = new WorkingActivity(() => now);
  activity.start();
  const working = new Working(activity, () => currentTheme, () => "esc");

  // Pre-delay (elapsed 100ms vs 120ms): same bullet bucket, same static pre-delay shimmer, same second.
  const f100 = working.render(100);
  now = 120;
  const f120 = working.render(100);
  assert.equal(f120, f100);

  // Inside active shimmer sweep (600ms..1600ms): exact elapsedMs drives sweep position.
  now = 800;
  const f800 = working.render(100);
  now = 840;
  const f840 = working.render(100);
  assert.notEqual(f840[0], f800[0]);

  // Post-sweep idle window (1600ms..4600ms): identical second + bullet bucket reuses cached frame.
  now = 2100;
  const f2100 = working.render(100);
  now = 2140;
  const f2140 = working.render(100);
  assert.equal(f2140, f2100);

  // Live NO_COLOR toggle invalidates immediately without calling invalidate().
  withEnv({ NO_COLOR: "1" }, () => {
    const noColorFrame = working.render(100);
    assert.notEqual(noColorFrame[0], f2100[0]);
    assert.ok(stripTerminalSequences(noColorFrame[0]!).startsWith("◦ Working "));
    assert.ok(noColorFrame[0]!.includes(codexTheme.fg("dim", "Working")));
  });

  // Theme switch invalidates immediately.
  currentTheme = lightTheme;
  const lightFrame = working.render(100);
  assert.notEqual(lightFrame[0], f2100[0]);

  // Explicit invalidate() forces fresh array.
  working.invalidate();
  const afterInvalidate = working.render(100);
  assert.notEqual(afterInvalidate, lightFrame);
  assert.deepEqual(afterInvalidate, lightFrame);
});

test("CodexEditor caches steady frames and invalidates on edits, thinkingLevel, NO_COLOR, theme, and invalidate()", () => {
  let currentTheme: Theme = codexTheme;
  let thinking = "medium";
  const editor = new CodexEditor(
    stubTui(),
    editorTheme,
    new TestKeybindingsManager(),
    () => currentTheme,
    undefined,
    undefined,
    { getThinkingLevel: () => thinking },
  );
  editor.setText("hello world");

  const first = editor.render(80);
  const second = editor.render(80);
  assert.equal(second, first);

  // Thinking level change to max tints prompt/cursor.
  thinking = "max";
  const maxFrame = editor.render(80);
  assert.notEqual(maxFrame, first);
  assert.notDeepEqual(maxFrame, first);

  // Live NO_COLOR toggle invalidates composer surface background.
  withEnv({ NO_COLOR: "1" }, () => {
    const plain = editor.render(80);
    assert.notDeepEqual(plain, maxFrame);
    assert.equal(composerSurfaceBgAnsi(currentTheme), "");
  });

  // Theme switch invalidates.
  currentTheme = lightTheme;
  const lightFrame = editor.render(80);
  assert.notDeepEqual(lightFrame, maxFrame);

  // Explicit text mutation invalidates.
  editor.setText("updated draft");
  const updated = editor.render(80);
  assert.ok(stripTerminalSequences(updated.join("\n")).includes("updated draft"));

  // Explicit invalidate() busts frame cache.
  editor.invalidate();
  const afterInvalidate = editor.render(80);
  assert.notEqual(afterInvalidate, updated);
  assert.deepEqual(afterInvalidate, updated);
});

test("palette helpers preserve exact shimmer, bullet, and softened token behavior across themes and NO_COLOR", () => {
  const s0 = summaryShimmer("Working", 0, codexTheme, false);
  const s300 = summaryShimmer("Working", 300, codexTheme, false);
  assert.equal(s0, s300);
  const s2000 = summaryShimmer("Working", 2000, codexTheme, false);
  const s3500 = summaryShimmer("Working", 3500, codexTheme, false);
  assert.equal(s2000, s3500);
  assert.notEqual(summaryShimmer("Working", 900, codexTheme, false), s2000);

  // Non-ASCII and RTL paths stay intact.
  const cjk = summaryShimmer("工作中", 900, codexTheme, false);
  assert.equal(stripTerminalSequences(cjk), "工作中");
  const rtl = summaryShimmer("שלום", 900, codexTheme, false);
  assert.equal(rtl, codexTheme.fg("dim", "שלום"));

  // Shimmer bullet memoizes per theme and reacts to theme differences.
  assert.notEqual(shimmerBullet(1000, codexTheme, false, true), shimmerBullet(1000, lightTheme, false, true));

  // Softened token respects NO_COLOR and light/dark themes.
  const darkSoft = paintSoftenedToken(codexTheme, "syntaxType", "gpt-5");
  const lightSoft = paintSoftenedToken(lightTheme, "syntaxType", "gpt-5");
  assert.notEqual(darkSoft, lightSoft);
  withEnv({ NO_COLOR: "1" }, () => {
    assert.equal(paintSoftenedToken(codexTheme, "syntaxType", "gpt-5"), codexTheme.fg("syntaxType", "gpt-5"));
  });
});

test("renderReadGroup caches layout in member.cache and invalidates on single-token recolor", () => {
  const directory = mkdtempSync(join(tmpdir(), "codex-read-theme-"));
  const themeFile = join(directory, "theme.json");
  const palette = JSON.parse(readFileSync("extensions/codex-ui/themes/codex-pi.json", "utf8"));
  const makeTheme = (accent: string) => {
    palette.colors.accent = accent;
    writeFileSync(themeFile, JSON.stringify(palette));
    return loadThemeFromPath(themeFile, "truecolor");
  };

  try {
    const cache = new ToolRenderCache();
    const readGroup: { members: ReadMember[]; version: number } = { members: [], version: 1 };
    const member: ReadMember = {
      id: "r1",
      cache: cache.scope(),
      path: "src/index.ts",
      fullPath: "/repo/src/index.ts",
      status: "completed",
      content: [{ type: "text", text: "const x = 1;\n" }],
      revision: 1,
      group: readGroup,
    };
    readGroup.members.push(member);

    const redTheme = makeTheme("#ff0000");
    const greenTheme = makeTheme("#00ff00");

    const first = renderReadGroup(member, false, redTheme, 100);
    const missesAfterFirst = cache.stats().layouts.misses;
    const second = renderReadGroup(member, false, redTheme, 100);
    assert.equal(cache.stats().layouts.misses, missesAfterFirst);
    assert.deepEqual(second, first);
    assert.ok(first.join("\n").includes("38;2;255;0;0mRead"));

    const recolored = renderReadGroup(member, false, greenTheme, 100);
    assert.ok(recolored.join("\n").includes("38;2;0;255;0mRead"));
    assert.notDeepEqual(recolored, first);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("renderBashGroup incremental cleaning and compact selection match fresh non-incremental render byte-for-byte", () => {
  const cache = new ToolRenderCache();
  const group: { members: BashMember[]; version: number } = { members: [], version: 1 };
  const member: BashMember = {
    id: "b1",
    cache: cache.scope(),
    command: "echo test",
    commandRevision: 1,
    outputRevision: 0,
    status: "running",
    content: [{ type: "text", text: "" }],
    group,
  };
  group.members.push(member);

  const chunks = [
    "  \n    \x1b[32mline 0\x1b[0m\n    line 1\n",
    "    \x1b[33m",
    "line 2 continued\x1b[0m\n      \n      \n    line 3\n",
    "  unindented line 4\n    line 5\n  ",
  ];
  let acc = "";
  for (const chunk of chunks) {
    acc += chunk;
    member.outputRevision++;
    member.content = [{ type: "text", text: acc }];
    for (const expanded of [false, true]) {
      const incremental = renderBashGroup(group, expanded, codexTheme, 90, "ctrl+o");
      const freshCache = new ToolRenderCache();
      const freshGroup: { members: BashMember[]; version: number } = { members: [], version: 1 };
      freshGroup.members.push({
        id: "b1",
        cache: freshCache.scope(),
        command: "echo test",
        commandRevision: 1,
        outputRevision: 1,
        status: "running",
        content: [{ type: "text", text: acc }],
        group: freshGroup,
      });
      const fresh = renderBashGroup(freshGroup as BashGroup, expanded, codexTheme, 90, "ctrl+o");
      assert.deepEqual(incremental, fresh);
    }
  }
});

test("CodexFooter and renderDisplayDiff react to live NO_COLOR and width changes cleanly", () => {
  let rate: string | undefined = "≈42 t/s";
  let bashMode = false;
  const footer = new CodexFooter({
    cwd: "/workspace/pi-ext",
    home: "/workspace",
    getModelId: () => "gpt-5.3-codex",
    getThinkingLevel: () => "high",
    getContextUsage: () => ({ percent: 25 }),
    getBranch: () => "perf/codex-ui",
    getTheme: () => codexTheme,
    getExtensionStatuses: () => new Map(),
    getRate: () => rate,
    isBashMode: () => bashMode,
    getSpeed: () => ({ tier: "ultrafast", iconStyle: "unicode" }),
  });

  const wide = footer.render(120);
  assert.deepEqual(footer.render(120), wide);
  bashMode = true;
  const withBash = footer.render(120);
  assert.equal(withBash.length, 2);
  rate = undefined;
  const inlineBash = footer.render(120);
  assert.equal(inlineBash.length, 1);

  withEnv({ NO_COLOR: "1" }, () => {
    const plain = footer.render(120);
    for (const line of plain) {
      assert.equal(stripTerminalSequences(line), line);
    }
  });

  // Diff fast path matches narrow wrapping and background fill.
  const diffLines: DisplayDiffLine[] = [
    { kind: "hunk", lineNumber: undefined, text: "" },
    { kind: "added", lineNumber: 10, text: "const x = 1;" },
    { kind: "removed", lineNumber: 10, text: "const y = 'a very long string that should wrap cleanly at narrow terminal width';" },
  ];
  const renderedWide = renderDisplayDiff(diffLines, darkTheme, 100, "file.ts");
  const renderedNarrow = renderDisplayDiff(diffLines, darkTheme, 40, "file.ts");
  assert.ok(renderedNarrow.length > renderedWide.length);
  assert.ok(renderedWide[0]!.includes("⋮"));
});

test("Wave 3 steady-frame caches work through Pi global theme Proxy and invalidate on theme switch and NO_COLOR", () => {
  initTheme("dark", false);
  try {
    const header = new CodexHeader({
      version: "1.9.1",
      cwd: "/workspace/pi-ext",
      home: "/workspace",
      getModelId: () => "gpt-5.3-codex",
      getThinkingLevel: () => "high",
      getTheme: () => globalThemeProxy,
    });
    const hDark1 = header.render(100);
    const hDark2 = header.render(100);
    assert.equal(hDark2, hDark1);

    const cache = new ToolRenderCache();
    const bashGroup: { members: BashMember[] } = { members: [] };
    const bashMember: BashMember = {
      id: "b-proxy",
      cache: cache.scope(),
      command: "echo hi",
      commandRevision: 1,
      outputRevision: 1,
      status: "completed",
      content: [{ type: "text", text: "alpha\nbeta\n" }],
      group: bashGroup as BashGroup,
    };
    bashGroup.members.push(bashMember);

    const bDark1 = renderBashGroup(bashGroup as BashGroup, true, globalThemeProxy, 80, "ctrl+o");
    const bDark2 = renderBashGroup(bashGroup as BashGroup, true, globalThemeProxy, 80, "ctrl+o");
    assert.equal(bDark2, bDark1);

    const readGroup: { members: ReadMember[]; version: number } = { members: [], version: 1 };
    const readMember: ReadMember = {
      id: "r-proxy",
      cache: cache.scope(),
      path: "src/app.ts",
      fullPath: "/repo/src/app.ts",
      status: "completed",
      content: [{ type: "text", text: "export const a = 1;\n" }],
      revision: 1,
      group: readGroup,
    };
    readGroup.members.push(readMember);

    const rDark1 = renderReadGroup(readMember, false, globalThemeProxy, 80);
    const rDark2 = renderReadGroup(readMember, false, globalThemeProxy, 80);
    assert.equal(rDark2, rDark1);

    // Switching global theme via initTheme() updates Proxy target colors; all caches must invalidate without calling invalidate().
    initTheme("light", false);
    const hLight = header.render(100);
    const bLight = renderBashGroup(bashGroup as BashGroup, true, globalThemeProxy, 80, "ctrl+o");
    const rLight = renderReadGroup(readMember, false, globalThemeProxy, 80);
    assert.notDeepEqual(hLight, hDark1);
    assert.notDeepEqual(bLight, bDark1);
    assert.notDeepEqual(rLight, rDark1);

    // Live NO_COLOR toggle invalidates steady guards immediately.
    withEnv({ NO_COLOR: "1" }, () => {
      const bPlain = renderBashGroup(bashGroup as BashGroup, true, globalThemeProxy, 80, "ctrl+o");
      assert.equal(bPlain.length, bLight.length);
      assert.equal(renderBashGroup(bashGroup as BashGroup, true, globalThemeProxy, 80, "ctrl+o"), bPlain);
    });
  } finally {
    initTheme("dark", false);
  }
});

test("Wave 3 incremental expanded bash streaming and resize caches stay byte-exact across wrapping and dedent changes", () => {
  const cache = new ToolRenderCache();
  const group: { members: BashMember[] } = { members: [] };
  const member: BashMember = {
    id: "b-stream-wrap",
    cache: cache.scope(),
    command: "pnpm test",
    commandRevision: 1,
    outputRevision: 0,
    status: "running",
    content: [{ type: "text", text: "" }],
    group: group as BashGroup,
  };
  group.members.push(member);

  const chunks = [
    "    \x1b[32mPASS\x1b[0m short line 0\n    a very long wrapped line that definitely exceeds thirty-five columns in width\n",
    "    \n    \n    another line after collapsed blank\n",
    "  dedent drops from 4 to 2 mid-stream\n    trailing line\n",
  ];
  let acc = "";
  for (const chunk of chunks) {
    acc += chunk;
    member.outputRevision++;
    member.content = [{ type: "text", text: acc }];
    for (const width of [35, 80, 35]) {
      const incremental = renderBashGroup(group as BashGroup, true, codexTheme, width, "ctrl+o");
      const freshCache = new ToolRenderCache();
      const freshGroup: { members: BashMember[] } = { members: [] };
      freshGroup.members.push({
        id: "b-stream-wrap",
        cache: freshCache.scope(),
        command: "pnpm test",
        commandRevision: 1,
        outputRevision: 1,
        status: "running",
        content: [{ type: "text", text: acc }],
        group: freshGroup as BashGroup,
      });
      const fresh = renderBashGroup(freshGroup as BashGroup, true, codexTheme, width, "ctrl+o");
      assert.deepEqual(incremental, fresh);
    }
  }

  // Settled resize + theme switch must match fresh render byte-for-byte.
  member.status = "completed";
  member.outputRevision++;
  for (const theme of [codexTheme, lightTheme, codexTheme]) {
    for (const width of [120, 80, 40]) {
      const actual = renderBashGroup(group as BashGroup, true, theme, width, "ctrl+o");
      const freshCache = new ToolRenderCache();
      const freshGroup: { members: BashMember[] } = { members: [] };
      freshGroup.members.push({
        id: "b-stream-wrap",
        cache: freshCache.scope(),
        command: "pnpm test",
        commandRevision: 1,
        outputRevision: 1,
        status: "completed",
        content: [{ type: "text", text: acc }],
        group: freshGroup as BashGroup,
      });
      const expected = renderBashGroup(freshGroup as BashGroup, true, theme, width, "ctrl+o");
      assert.deepEqual(actual, expected);
    }
  }
});

test("Wave 3 codexTools.diff prepared resize and collapsed count caches match fresh renderDisplayDiff byte-for-byte", () => {
  const allLines: DisplayDiffLine[] = [
    { kind: "hunk", lineNumber: undefined, text: "⋮" },
    { kind: "context", lineNumber: 1, text: "export function greet(name: string) {" },
    { kind: "removed", lineNumber: 2, text: "  return `hello ${name}`;" },
    { kind: "added", lineNumber: 2, text: "  return `hello, ${name} — welcome to a long line with 中文字符 wrapping!`;" },
    { kind: "context", lineNumber: 3, text: "}" },
  ];
  const highlighted = allLines.map((l) => l.text);

  for (const theme of [darkTheme, lightTheme, darkTheme]) {
    for (const width of [120, 80, 36, 120]) {
      const expandedOut = codexTools.diff({
        tool: "edit",
        path: "src/greet.ts",
        visible: allLines,
        allLines,
        collapsedLimit: 3,
        highlighted,
        stats: { added: 1, removed: 1 },
        pureAddition: false,
        expanded: true,
        theme,
        width,
        expandKeys: "ctrl+o",
      });
      const directOut = renderDisplayDiff(allLines, theme, width, "src/greet.ts", highlighted);
      assert.deepEqual(expandedOut, directOut);

      const collapsedOut = codexTools.diff({
        tool: "edit",
        path: "src/greet.ts",
        visible: allLines.slice(0, 3),
        allLines,
        collapsedLimit: 3,
        highlighted: highlighted.slice(0, 3),
        stats: { added: 1, removed: 1 },
        pureAddition: false,
        expanded: false,
        theme,
        width,
        expandKeys: "ctrl+o",
      });
      assert.ok(collapsedOut.length >= 4);
      assert.ok(stripTerminalSequences(collapsedOut.at(-1)!).includes("to expand"));
    }
  }
});

test("renderBashGroup streaming updates release all streaming caches on completion regardless of revision or view", () => {
  const makeMember = (id: string) => {
    const cache = new ToolRenderCache();
    const group: { members: BashMember[]; version: number } = { members: [], version: 1 };
    const member: BashMember = {
      id,
      cache: cache.scope(),
      command: "seq 1 120",
      commandRevision: 1,
      outputRevision: 0,
      status: "running",
      content: [{ type: "text", text: "" }],
      group,
    };
    group.members.push(member);
    return { cache, group, member };
  };

  // Case 1: Status flips to completed with unchanged outputRevision (cache hit path).
  {
    const { group, member } = makeMember("b-same-rev");
    let acc = "";
    for (let i = 1; i <= 120; i++) {
      acc += `  line ${i}\n`;
      member.outputRevision = i;
      member.content = [{ type: "text", text: acc }];
      renderBashGroup(group, false, codexTheme, 90, "ctrl+o");
      renderBashGroup(group, true, codexTheme, 90, "ctrl+o");
    }
    assert.equal(hasStreamingBashCaches(member), true);

    member.status = "completed";
    const settledCompact = renderBashGroup(group, false, codexTheme, 90, "ctrl+o");
    assert.equal(hasStreamingBashCaches(member), false);
    const settledExpanded = renderBashGroup(group, true, codexTheme, 90, "ctrl+o");
    assert.equal(hasStreamingBashCaches(member), false);

    const fresh = makeMember("b-same-rev-fresh");
    fresh.member.status = "completed";
    fresh.member.outputRevision = 1;
    fresh.member.content = [{ type: "text", text: acc }];
    assert.deepEqual(settledCompact, renderBashGroup(fresh.group as BashGroup, false, codexTheme, 90, "ctrl+o"));
    assert.deepEqual(settledExpanded, renderBashGroup(fresh.group as BashGroup, true, codexTheme, 90, "ctrl+o"));
  }

  // Case 2: Expanded while running, then completed with bumped outputRevision while collapsed.
  {
    const { group, member } = makeMember("b-collapsed-settle");
    member.outputRevision = 1;
    member.content = [{ type: "text", text: "line 1\nline 2\nline 3\n" }];
    renderBashGroup(group, true, codexTheme, 90, "ctrl+o");
    assert.equal(hasStreamingBashCaches(member), true);

    member.outputRevision = 2;
    member.status = "completed";
    member.content = [{ type: "text", text: "line 1\nline 2\nline 3\nline 4\n" }];
    renderBashGroup(group, false, codexTheme, 90, "ctrl+o");
    assert.equal(hasStreamingBashCaches(member), false);
  }

  // Case 3: Invalidated cache scope (`cache.clear()`) does not retain streaming caches in either view.
  {
    const { cache, group, member } = makeMember("b-cleared-scope");
    member.outputRevision = 1;
    member.content = [{ type: "text", text: "line 1\nline 2\n" }];
    renderBashGroup(group, false, codexTheme, 90, "ctrl+o");
    renderBashGroup(group, true, codexTheme, 90, "ctrl+o");
    assert.equal(hasStreamingBashCaches(member), true);

    cache.clear();
    assert.equal(member.cache.active, false);
    renderBashGroup(group, false, codexTheme, 90, "ctrl+o");
    assert.equal(hasStreamingBashCaches(member), false);
    renderBashGroup(group, true, codexTheme, 90, "ctrl+o");
    assert.equal(hasStreamingBashCaches(member), false);
  }
});
