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
import { renderClaudeHeader } from "../src/claude-components.js";
import { analyzeClaudeBash, renderClaudeBashGroup, renderClaudeReadGroup } from "../src/claude-tools.js";
import { ClaudeEditor, ClaudeHeader } from "../src/components.js";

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
  test("Claude editor matches fresh frames after typing, Bash mode, NO_COLOR and theme changes", () => {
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

    const beforeSwitch = editor.render(80);
    activateTheme({ border: "#123456", text: "#abcdef" }, "truecolor");
    const afterSwitch = editor.render(80);
    assert.notDeepEqual(afterSwitch, beforeSwitch);
    assert.deepEqual(afterSwitch, freshRender("!echo hello\nsecond line", 80));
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

  test("Read and Bash honor session reset, Pi theme changes and caller mutations", () => {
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
