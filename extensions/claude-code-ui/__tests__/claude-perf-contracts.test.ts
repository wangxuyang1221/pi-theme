import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, test } from "vitest";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type EditorTheme, type TUI } from "@earendil-works/pi-tui";

import type { BashGroup, BashMember } from "../../../shared/ui/bash-groups.js";
import type { ReadMember, ReadRow } from "../../../shared/ui/read-groups.js";
import { ToolRenderCache } from "../../../shared/ui/render-cache.js";
import { withEnv } from "../../../test-support/env.js";
import {
  renderClaudeEditorFrame,
  renderClaudeFooter,
  renderClaudeHeader,
  renderClaudeWorking,
} from "../src/claude-components.js";
import { CLAUDE_RGB, renderShimmerText } from "../src/claude-palette.js";
import {
  analyzeClaudeBash,
  renderClaudeBashGroup,
  renderClaudeDiff,
  renderClaudeReadGroup,
} from "../src/claude-tools.js";
import { ClaudeEditor, ClaudeFooter, ClaudeHeader } from "../src/components.js";
import { claudeToolPresentation } from "../src/remote-tools.js";
import { Working, WORKING_FRAME_MS, WorkingActivity } from "../src/working.js";

const themeModule = await import(
  pathToFileURL(resolve("node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js")).href
) as {
  loadThemeFromPath: (path: string, mode?: "truecolor" | "256color") => Theme;
  setThemeInstance: (theme: Theme) => void;
  initTheme: (name: string, watch?: boolean) => void;
  theme: Theme;
};

const THEME_PATH = resolve("extensions/claude-code-ui/themes/claude-code.json");
const PALETTE = JSON.parse(readFileSync(THEME_PATH, "utf8")) as { colors: Record<string, string> };
const themeDir = mkdtempSync(join(tmpdir(), "claude-perf-contracts-"));
let themeSeq = 0;

function loadTheme(overrides: Record<string, string> = {}, mode: "truecolor" | "256color" = "truecolor"): Theme {
  const file = join(themeDir, `theme-${themeSeq++}.json`);
  writeFileSync(file, JSON.stringify({ ...PALETTE, colors: { ...PALETTE.colors, ...overrides } }));
  return themeModule.loadThemeFromPath(file, mode);
}

function activateTheme(overrides: Record<string, string> = {}, mode: "truecolor" | "256color" = "truecolor"): Theme {
  const loaded = loadTheme(overrides, mode);
  themeModule.setThemeInstance(loaded);
  return loaded;
}

afterAll(() => {
  themeModule.initTheme("dark", false);
  rmSync(themeDir, { recursive: true, force: true });
});

function createFakeKeybindings(map: Record<string, string[]> = {}): KeybindingsManager {
  return {
    getKeys: (id: string) => map[id] ?? [],
    matches: (data: string, id: string) => data === "\x7f" && id === "tui.editor.deleteCharBackward",
  } as unknown as KeybindingsManager;
}

function createEditorTheme(): EditorTheme {
  return {
    borderColor: (text: string) => text,
    selectList: {
      selectedPrefix: (text: string) => text,
      selectedText: (text: string) => text,
      description: (text: string) => text,
      scrollInfo: (text: string) => text,
      noMatch: (text: string) => text,
    },
  };
}

describe("claude-code-ui performance cache parity contracts", () => {
  test("renderShimmerText cache matches uncached terracotta SGR formula across phases and modes", () => {
    const tcTheme = loadTheme({}, "truecolor");
    const c256Theme = loadTheme({}, "256color");
    const expectedUncached = (text: string, step: number): string => {
      const chars = Array.from(text);
      const period = chars.length + 10;
      const center = (step % period) - 3;
      return chars.map((ch, index) => {
        const dist = Math.abs(index - center);
        const rgb = dist === 0 ? CLAUDE_RGB.terracottaBright : dist === 1 ? CLAUDE_RGB.terracottaMid : CLAUDE_RGB.terracotta;
        return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${ch}`;
      }).join("") + "\x1b[39m";
    };

    for (const verb of ["Clauding…", "Synthesizing…", "CustomVerb"]) {
      for (const step of [-5, 0, 1, 3, 7, 15, 29, 100]) {
        const first = renderShimmerText(verb, step, tcTheme);
        const second = renderShimmerText(verb, step, tcTheme);
        assert.equal(first, expectedUncached(verb, step), `shimmer mismatch for ${verb} step=${step}`);
        assert.equal(second, first, "cached shimmer frame must be identical");
      }
      assert.equal(renderShimmerText(verb, 4, c256Theme), c256Theme.fg("accent", verb));
    }
  });

  test("Working frame and detail caches follow ticks, seconds, tokens, interrupt keys, and live theme proxies", () => {
    let now = 1000;
    const activity = new WorkingActivity(() => now);
    activity.start();
    let interrupt = "esc";
    activateTheme({}, "truecolor");
    const working = new Working(activity, () => themeModule.theme, () => interrupt);

    const assertMatchesDirect = (width: number, label: string) => {
      const actual = working.render(width);
      const expected = renderClaudeWorking(
        activity.elapsed(),
        activity.estimatedStreamTokens(),
        Math.max(0, activity.turnCount - 1),
        WORKING_FRAME_MS,
        themeModule.theme,
        width,
        interrupt,
      );
      assert.deepEqual(actual, expected, label);
    };

    // Steady render inside the same tick and second.
    now = 2100;
    assertMatchesDirect(90, "initial render");
    const steadyCopy = working.render(90);
    steadyCopy.push("mutated");
    assertMatchesDirect(90, "steady render after caller mutation");

    // Advance within same second but next animation tick (detail cache hit, shimmer advances).
    now = 2200;
    assertMatchesDirect(90, "next shimmer tick in same second");

    // Advance to next second and add tokens.
    now = 3200;
    activity.recordStreamDelta(800);
    assertMatchesDirect(90, "next second with tokens");

    // Narrow widths toggle interrupt & token segments.
    assertMatchesDirect(45, "width 45 hides interrupt and tokens");
    assertMatchesDirect(50, "width 50 shows interrupt, hides tokens");
    assertMatchesDirect(90, "restore width 90");

    // Interrupt key change & live theme proxy mutation invalidate cleanly.
    interrupt = "f8";
    assertMatchesDirect(90, "interrupt key changed");

    const beforeRecolor = working.render(90);
    activateTheme({ dim: "#112233", muted: "#445566" }, "truecolor");
    const afterRecolor = working.render(90);
    assert.notDeepEqual(afterRecolor, beforeRecolor, "live proxy recolor must invalidate Working cache");
    assertMatchesDirect(90, "live proxy recolor parity");

    working.invalidate();
    assertMatchesDirect(90, "after invalidate()");
  });

  test("ClaudeEditor frame and line-paint caches stay parity-exact under typing, bash mode, NO_COLOR, and theme proxy changes", () => {
    activateTheme({}, "truecolor");
    let showHwCursor = false;
    const tui = {
      requestRender() {},
      terminal: { columns: 90, rows: 30 },
      getShowHardwareCursor: () => showHwCursor,
    } as unknown as TUI;

    const editor = new ClaudeEditor(
      tui,
      createEditorTheme(),
      createFakeKeybindings(),
      () => themeModule.theme,
    );
    editor.focused = true;

    const freshRender = (text: string, width: number): string[] => {
      const fresh = new ClaudeEditor(
        tui,
        createEditorTheme(),
        createFakeKeybindings(),
        () => themeModule.theme,
      );
      fresh.focused = true;
      fresh.setText(text);
      return fresh.render(width);
    };

    // Steady render & caller mutation isolation.
    editor.setText("line 1\nline 2\nline 3");
    const first = editor.render(80);
    const second = editor.render(80);
    assert.deepEqual(second, first);
    second.push("corrupted");
    assert.deepEqual(editor.render(80), first);
    assert.deepEqual(editor.render(80), freshRender("line 1\nline 2\nline 3", 80));

    // Typing burst mutates only the last line while reusing border and unchanged lines.
    editor.handleInput("!");
    assert.deepEqual(editor.render(80), freshRender("line 1\nline 2\nline 3!", 80));

    // Bash mode cursor tinting & NO_COLOR + hardware cursor toggles.
    editor.setText("!echo hello\nsecond line");
    assert.deepEqual(editor.render(80), freshRender("!echo hello\nsecond line", 80));

    showHwCursor = true;
    assert.deepEqual(editor.render(80), freshRender("!echo hello\nsecond line", 80));
    showHwCursor = false;

    withEnv({ NO_COLOR: "1" }, () => {
      assert.deepEqual(editor.render(80), freshRender("!echo hello\nsecond line", 80));
    });

    // Live proxy theme color mutation invalidates cached borders and painted lines.
    const beforeSwitch = editor.render(80);
    activateTheme({ border: "#123456", text: "#abcdef" }, "truecolor");
    const afterSwitch = editor.render(80);
    assert.notDeepEqual(afterSwitch, beforeSwitch);
    assert.deepEqual(afterSwitch, freshRender("!echo hello\nsecond line", 80));

    // Direct renderClaudeEditorFrame without cache stays byte-identical on degenerate border index.
    const degenerate = renderClaudeEditorFrame(["a", "b"], 1, 20, themeModule.theme, false, false, 2, false);
    assert.equal(degenerate.length, 2);
  });

  test("ClaudeFooter arithmetic speed badge selection and NO_COLOR suppression match across widths", () => {
    const theme = loadTheme({}, "truecolor");
    const widths = [120, 96, 84, 72, 50, 30, 12, 5, 1];
    for (const tier of ["priority", "ultrafast"] as const) {
      for (const iconStyle of ["nf-md", "unicode"] as const) {
        for (const bashMode of [false, true]) {
          for (const width of widths) {
            const direct = renderClaudeFooter({
              width,
              modelId: "claude-opus-4-6",
              thinking: "high",
              branch: "perf/opt",
              contextPercent: 42,
              rate: "≈150 t/s",
              bashMode,
              status: "  Syncing   workspace  ",
              speed: { tier, iconStyle },
              keybindings: createFakeKeybindings({
                "app.thinking.cycle": ["shift+tab"],
                "app.interrupt": ["escape"],
              }),
              theme,
            });
            const footer = new ClaudeFooter({
              cwd: "/repo",
              getModelId: () => "claude-opus-4-6",
              getThinkingLevel: () => "high",
              getBranch: () => "perf/opt",
              getContextUsage: () => ({ percent: 42 }),
              getExtensionStatuses: () => new Map([["status", "  Syncing   workspace  "]]),
              getRate: () => "≈150 t/s",
              isBashMode: () => bashMode,
              getSpeed: () => ({ tier, iconStyle }),
              getKeybindings: () => createFakeKeybindings({
                "app.thinking.cycle": ["shift+tab"],
                "app.interrupt": ["escape"],
              }),
              getTheme: () => theme,
            });
            assert.deepEqual(footer.render(width), direct, `footer mismatch tier=${tier} style=${iconStyle} bash=${bashMode} w=${width}`);
          }
        }
      }
    }

    withEnv({ NO_COLOR: "1" }, () => {
      const footer = new ClaudeFooter({
        cwd: "/repo",
        getModelId: () => "claude-opus-4-6",
        getThinkingLevel: () => "high",
        getBranch: () => "main",
        getContextUsage: () => ({ percent: 90 }),
        getExtensionStatuses: () => new Map([["status", "ok"]]),
        getRate: () => "≈90 t/s",
        isBashMode: () => false,
        getSpeed: () => ({ tier: "ultrafast", iconStyle: "unicode" }),
        getTheme: () => theme,
      });
      const lines = footer.render(100);
      assert.ok(!lines.some((line) => line.includes("\x1b")), "NO_COLOR footer must emit zero ANSI sequences");
    });
  });

  test("ClaudeHeader reacts to live theme proxy mutations", () => {
    activateTheme({}, "truecolor");
    const header = new ClaudeHeader({
      version: "1.9.1",
      cwd: "/repo",
      home: "/home/dev",
      userName: "dev",
      getModelId: () => "claude-opus",
      getThinkingLevel: () => "high",
      getBranch: () => "main",
      getTheme: () => themeModule.theme,
    });
    const before = header.render(100);
    activateTheme({ muted: "#112233", borderMuted: "#445566" }, "truecolor");
    const after = header.render(100);
    assert.notDeepEqual(after, before);
    assert.deepEqual(after, renderClaudeHeader({
      width: 100,
      version: "1.9.1",
      cwd: "/repo",
      home: "/home/dev",
      userName: "dev",
      modelId: "claude-opus",
      thinking: "high",
      branch: "main",
      theme: themeModule.theme,
    }));
  });

  test("incremental Bash streaming matches fresh analysis even with split escape sequences and dedent changes", () => {
    const theme = loadTheme({}, "truecolor");
    const cache = new ToolRenderCache();
    const member: BashMember = {
      id: "stream-1",
      cache: cache.scope(),
      group: undefined!,
      command: "pnpm test",
      commandRevision: 1,
      outputRevision: 0,
      status: "running",
      content: [{ type: "text", text: "" }],
    };
    const group: BashGroup = { members: [member] };
    member.group = group;

    const chunks = [
      "    \x1b[32mPASS\x1b[0m suite 1\n    \x1b[33mWARN",
      " still open\x1b[0m line 2\n    line 3 with spaces " + "word ".repeat(30),
      "\n  less indented line 4\nline 5 zero indent\n",
      "line 6\n\n\nline 7\nline 8\n",
    ];

    let acc = "";
    for (const chunk of chunks) {
      acc += chunk;
      member.content = [{ type: "text", text: acc }];
      member.outputRevision++;

      const freshMember: BashMember = {
        ...member,
        id: "fresh",
        cache: new ToolRenderCache().scope(),
        group: undefined!,
      };
      freshMember.group = { members: [freshMember] };

      assert.deepEqual(analyzeClaudeBash(member), analyzeClaudeBash(freshMember));
      for (const expanded of [false, true]) {
        for (const width of [100, 60, 120]) {
          assert.deepEqual(
            renderClaudeBashGroup(group, expanded, theme, width, "ctrl+o"),
            renderClaudeBashGroup(freshMember.group, expanded, theme, width, "ctrl+o"),
            `bash streaming parity mismatch expanded=${expanded} width=${width}`,
          );
        }
      }
    }
  });

  test("Read lazy slicing preserves exact line counts and duplicate-line highlight parity on large files", () => {
    const theme = activateTheme({}, "truecolor");
    const makeSingleRead = (contentText: string, path = "src/big.ts", extra: Partial<ReadRow> = {}): ReadMember => {
      const cache = new ToolRenderCache();
      const members: ReadMember[] = [];
      const group = { members, version: 0 };
      const row = {
        id: "r1",
        cache: cache.scope(),
        path,
        fullPath: path,
        status: "completed",
        revision: 1,
        content: [{ type: "text", text: contentText }],
        group,
        ...extra,
      } as ReadMember;
      members.push(row);
      return row;
    };

    const bigLines = Array.from({ length: 2000 }, (_, i) => (i % 5 === 0 ? "" : i % 5 === 1 ? "  }" : `const x${i} = ${i};`));
    const bigText = `${bigLines.join("\n")}\n`;
    const collapsed = renderClaudeReadGroup(makeSingleRead(bigText), false, theme, 100).map(stripTerminalSequences).join("\n");
    assert.match(collapsed, /Read 2000 lines/);

    const expanded = renderClaudeReadGroup(makeSingleRead(bigText), true, theme, 100);
    const plainExpanded = expanded.map(stripTerminalSequences).join("\n");
    assert.match(plainExpanded, /Read 2000 lines/);
    assert.match(plainExpanded, /… \+1955 lines/);

    // Edge cases: empty, single newline, double trailing newline.
    assert.match(stripTerminalSequences(renderClaudeReadGroup(makeSingleRead(""), false, theme, 100).join("\n")), /Read 0 lines/);
    assert.match(stripTerminalSequences(renderClaudeReadGroup(makeSingleRead("\n"), false, theme, 100).join("\n")), /Read 1 line\b/);
    assert.match(stripTerminalSequences(renderClaudeReadGroup(makeSingleRead("a\n\n"), false, theme, 100).join("\n")), /Read 2 lines/);
  });

  test("renderClaudeDiff hoisted tokens and remote-tools themeFingerprint react cleanly to theme and NO_COLOR changes", () => {
    const t1 = loadTheme({ success: "#00ff00", error: "#ff0000" }, "truecolor");
    const t2 = loadTheme({ success: "#0000ff", error: "#ffff00" }, "truecolor");
    const lines = [
      { kind: "hunk" as const, lineNumber: undefined, text: "@@ -1,2 +1,2 @@" },
      { kind: "removed" as const, lineNumber: 1, text: "const a = 1;" },
      { kind: "added" as const, lineNumber: 1, text: "const a = 2;" },
      { kind: "context" as const, lineNumber: 2, text: "export { a };" },
    ];
    const diff1 = renderClaudeDiff(lines, t1, 80, "a.ts", 2, false);
    const diff2 = renderClaudeDiff(lines, t2, 80, "a.ts", 2, false);
    assert.notDeepEqual(diff1, diff2);

    const c256a = loadTheme({ accent: "#ff0000" }, "256color");
    const c256b = loadTheme({ accent: "#00ff00" }, "256color");
    assert.notEqual(
      claudeToolPresentation.themeFingerprint(c256a, false),
      claudeToolPresentation.themeFingerprint(c256b, false),
    );
    const colorFp = claudeToolPresentation.themeFingerprint(t1, false);
    withEnv({ NO_COLOR: "1" }, () => {
      assert.notEqual(claudeToolPresentation.themeFingerprint(t1, false), colorFp);
    });
  });

  test("O(1) Read and Bash steady-frame guards honor cache.clear(), live theme Proxy swaps, and caller mutations", () => {
    activateTheme({}, "truecolor");
    const readCache = new ToolRenderCache();
    const readMembers: ReadMember[] = [];
    const readGroup = { members: readMembers, version: 0 };
    const readRow = {
      id: "r-steady",
      cache: readCache.scope(),
      path: "src/app.ts",
      fullPath: "src/app.ts",
      status: "completed",
      revision: 1,
      content: [{ type: "text", text: "export const alpha = 1;\nexport const beta = 'hello';\n" }],
      group: readGroup,
    } as ReadMember;
    readMembers.push(readRow);

    const r1 = renderClaudeReadGroup(readRow, true, themeModule.theme, 100);
    const r2 = renderClaudeReadGroup(readRow, true, themeModule.theme, 100);
    assert.deepEqual(r2, r1);
    r2.push("mutated");
    assert.deepEqual(renderClaudeReadGroup(readRow, true, themeModule.theme, 100), r1);

    // Live proxy recolor on syntaxKeyword & toolDiffContext invalidates both steady-frame and cross-call highlight caches.
    activateTheme({ syntaxKeyword: "#11aa22", toolDiffContext: "#556677" }, "truecolor");
    const rRecolored = renderClaudeReadGroup(readRow, true, themeModule.theme, 100);
    assert.notDeepEqual(rRecolored, r1);

    // Ephemeral fresh ReadRow (like nested codemode child) matches mounted row byte-for-byte.
    const ephemeralMembers: ReadMember[] = [];
    const ephemeralGroup = { members: ephemeralMembers, version: 0 };
    const ephemeralRow = {
      ...readRow,
      cache: new ToolRenderCache().scope(),
      group: ephemeralGroup,
    } as ReadMember;
    ephemeralMembers.push(ephemeralRow);
    assert.deepEqual(renderClaudeReadGroup(ephemeralRow, true, themeModule.theme, 100), rRecolored);

    // cache.clear() invalidates the steady-frame guard cleanly.
    readCache.clear();
    assert.deepEqual(renderClaudeReadGroup(readRow, true, themeModule.theme, 100), rRecolored);

    // Bash group steady-frame guard + live Proxy swap + cache.clear().
    activateTheme({}, "truecolor");
    const bashCache = new ToolRenderCache();
    const bashMember: BashMember = {
      id: "b-steady",
      cache: bashCache.scope(),
      group: undefined!,
      command: "pnpm test",
      commandRevision: 1,
      outputRevision: 1,
      status: "completed",
      content: [{ type: "text", text: " \x1b[32m✓\x1b[0m suite ok\nline two\n" }],
    };
    const bashGroup: BashGroup = { members: [bashMember] };
    bashMember.group = bashGroup;

    const b1 = renderClaudeBashGroup(bashGroup, true, themeModule.theme, 80, "ctrl+o");
    const b2 = renderClaudeBashGroup(bashGroup, true, themeModule.theme, 80, "ctrl+o");
    assert.deepEqual(b2, b1);
    b2.push("mutated");
    assert.deepEqual(renderClaudeBashGroup(bashGroup, true, themeModule.theme, 80, "ctrl+o"), b1);

    activateTheme({ toolOutput: "#223344" }, "truecolor");
    const bRecolored = renderClaudeBashGroup(bashGroup, true, themeModule.theme, 80, "ctrl+o");
    assert.notDeepEqual(bRecolored, b1);
    bashCache.clear();
    assert.deepEqual(renderClaudeBashGroup(bashGroup, true, themeModule.theme, 80, "ctrl+o"), bRecolored);
  });

  test("incremental Bash wrapping and plain-ASCII fast path match fresh renders across edge cases", () => {
    const theme = activateTheme({}, "truecolor");
    const cache = new ToolRenderCache();
    const member: BashMember = {
      id: "bash-wrap-edge",
      cache: cache.scope(),
      group: undefined!,
      command: "node run.mjs",
      commandRevision: 1,
      outputRevision: 0,
      status: "running",
      content: [{ type: "text", text: "" }],
    };
    const group: BashGroup = { members: [member] };
    member.group = group;

    const chunks = [
      "    short line 1\n    \x1b[32m✓\x1b[0m unicode symbol line with trailing words that will wrap cleanly at narrow width\n",
      "    a   b   superlongunbreakabletoken0123456789abcdefghijklmnopqrstuvwxyz0123456789\n",
      "        \n\n    trailing blank then line\n",
      "  dedent shrink triggers rebuild\n中文宽度测试 line with CJK and emoji 🚀\n",
      "zero-indent line " + "token ".repeat(20) + "\n",
    ];

    let acc = "";
    for (let idx = 0; idx < chunks.length; idx++) {
      acc += chunks[idx]!;
      member.content = [{ type: "text", text: acc }];
      member.outputRevision++;
      if (idx === chunks.length - 1) {
        member.status = "failed";
        acc += "\nCommand exited with code 2";
        member.content = [{ type: "text", text: acc }];
        member.outputRevision++;
      }

      const freshMember: BashMember = {
        ...member,
        id: "fresh-edge",
        cache: new ToolRenderCache().scope(),
        group: undefined!,
      };
      freshMember.group = { members: [freshMember] };

      for (const expanded of [false, true]) {
        for (const width of [120, 80, 42, 16]) {
          assert.deepEqual(
            renderClaudeBashGroup(group, expanded, theme, width, "ctrl+o"),
            renderClaudeBashGroup(freshMember.group, expanded, theme, width, "ctrl+o"),
            `bash fast-wrap parity mismatch chunk=${idx} expanded=${expanded} width=${width}`,
          );
        }
      }
    }
  });

  test("renderClaudeDiff fast path matches fallback path across widths, truncation, and theme changes", () => {
    const t1 = activateTheme({}, "truecolor");
    const t2 = loadTheme({ toolSuccessBg: "#112211", toolErrorBg: "#221111", toolDiffContext: "#aabbcc" }, "truecolor");
    // Proxy wrapper forces getThemeMemoToken(theme) === undefined so we compare fast path vs exact fallback path.
    const makeUnmemoized = (base: Theme): Theme => new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "fg") return (c: Parameters<Theme["fg"]>[0], s: string) => target.fg(c, s);
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const lines = [
      { kind: "hunk" as const, lineNumber: undefined, text: "@@ -1,5 +1,5 @@" },
      { kind: "context" as const, lineNumber: 1, text: "export function compute(x: number): number {" },
      { kind: "removed" as const, lineNumber: 2, text: "  return x * 2; // old implementation with a longer comment tail" },
      { kind: "added" as const, lineNumber: 2, text: "  return x * 3; // new implementation with a longer comment tail" },
      { kind: "added" as const, lineNumber: 3, text: "  // 中文注释与宽字符校验 🚀" },
      { kind: "context" as const, lineNumber: 4, text: "" },
      { kind: "context" as const, lineNumber: 5, text: "}" },
    ];

    for (const active of [t1, t2]) {
      const unmemoized = makeUnmemoized(active);
      for (const pureWrite of [false, true]) {
        for (const width of [120, 80, 45, 18]) {
          const fast = renderClaudeDiff(lines, active, width, "src/compute.ts", 2, pureWrite);
          const fallback = renderClaudeDiff(lines, unmemoized, width, "src/compute.ts", 2, pureWrite);
          assert.deepEqual(fast, fallback, `diff fast-path mismatch pureWrite=${pureWrite} width=${width}`);
        }
      }
    }
  });

  test("analyzeClaudeBash splits multi-line cleaned text when no cacheable prefix exists (initial and incremental)", () => {
    const cases = [
      { raw: "\x1b[?25lone\ntwo\n", expectedBody: ["[?25lone", "two"] },
      { raw: "\x1b[?25lone\n\n\ntwo\n\n", expectedBody: ["[?25lone", "", "two"] },
      { raw: "    \x1b[?25lone\n    \n    \n    two\n", expectedBody: ["[?25lone", "", "two"] },
    ];

    for (const { raw, expectedBody } of cases) {
      const member: BashMember = {
        id: "no-prefix-init",
        cache: new ToolRenderCache().scope(),
        group: undefined!,
        command: "printf test",
        commandRevision: 1,
        outputRevision: 1,
        status: "completed",
        content: [{ type: "text", text: raw }],
      };
      member.group = { members: [member] };
      assert.deepEqual(analyzeClaudeBash(member).body, expectedBody, `initial mismatch for ${JSON.stringify(raw)}`);
    }

    // Incremental suffix without cacheable prefix after a cached prefix must also split logical lines.
    const streamMember: BashMember = {
      id: "no-prefix-inc",
      cache: new ToolRenderCache().scope(),
      group: undefined!,
      command: "printf inc",
      commandRevision: 1,
      outputRevision: 1,
      status: "running",
      content: [{ type: "text", text: "head\n" }],
    };
    streamMember.group = { members: [streamMember] };
    assert.deepEqual(analyzeClaudeBash(streamMember).body, ["head"]);

    streamMember.outputRevision = 2;
    streamMember.content = [{ type: "text", text: "head\n\x1b[?25lone\n\n\ntwo\n" }];
    assert.deepEqual(analyzeClaudeBash(streamMember).body, ["head", "[?25lone", "", "two"]);

    streamMember.outputRevision = 3;
    streamMember.status = "completed";
    streamMember.content = [{ type: "text", text: "head\n\x1b[?25lone\n\n\ntwo\nthree\n" }];
    assert.deepEqual(analyzeClaudeBash(streamMember).body, ["head", "[?25lone", "", "two", "three"]);
  });
});
