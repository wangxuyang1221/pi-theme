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
import { renderBashGroup } from "../src/bash-group-layout.js";
import { CodexEditor, CodexHeader } from "../src/components.js";
import { renderReadGroup } from "../src/read-group-layout.js";
import { codexTools, renderDisplayDiff } from "../src/tools.js";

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

test("mounted editor layout follows scrolling, focus, terminal height and equal-length replacements", () => {
  const tui = stubTui(26);
  const create = () => new CodexEditor(tui, editorTheme, new TestKeybindingsManager(), () => codexTheme);
  const mounted = create();
  const reference = create();
  const draft = Array.from({ length: 45 }, (_, i) => `第${i}行 ${"word ".repeat(16)}`).join("\n");

  const compare = (width: number, act: (editor: CodexEditor) => void) => {
    act(mounted);
    act(reference);
    reference.invalidate();
    const expected = reference.render(width);
    assert.deepEqual(mounted.render(width), expected);
    assert.deepEqual(mounted.render(width), expected);
  };

  compare(72, editor => editor.setText(draft));
  compare(72, editor => { editor.focused = true; });
  Object.assign(tui.terminal, { rows: 44 });
  compare(72, () => {});
  compare(32, editor => editor.handleInput("\x1b[A"));
  compare(32, editor => editor.handleInput("\x1b[D"));
  compare(32, editor => editor.setText(draft.slice(0, -1) + "Z"));
  compare(84, editor => editor.insertTextAtCursor("界"));
  compare(84, editor => editor.setText(""));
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

test("the global Pi theme proxy invalidates mounted header, Bash and Read styles", () => {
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
    const bMisses = cache.stats().layouts.misses;
    const bDark2 = renderBashGroup(bashGroup as BashGroup, true, globalThemeProxy, 80, "ctrl+o");
    assert.deepEqual(bDark2, bDark1);
    assert.equal(cache.stats().layouts.misses, bMisses);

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
    const rMisses = cache.stats().layouts.misses;
    const rDark2 = renderReadGroup(readMember, false, globalThemeProxy, 80);
    assert.deepEqual(rDark2, rDark1);
    assert.equal(cache.stats().layouts.misses, rMisses);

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
      assert.deepEqual(renderBashGroup(bashGroup as BashGroup, true, globalThemeProxy, 80, "ctrl+o"), bPlain);
    });
  } finally {
    initTheme("dark", false);
  }
});

test("Codex diffs reuse the current syntax across resizes and keep the collapsed footer", () => {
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
      const directOut = renderDisplayDiff(structuredClone(allLines), theme, width, "src/greet.ts", highlighted.slice());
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
    assert.equal(Boolean(member.expandedRows || member.cleanPrefix), true);

    member.status = "completed";
    const settledCompact = renderBashGroup(group, false, codexTheme, 90, "ctrl+o");
    assert.equal(Boolean(member.expandedRows || member.cleanPrefix), false);
    const settledExpanded = renderBashGroup(group, true, codexTheme, 90, "ctrl+o");
    assert.equal(Boolean(member.expandedRows || member.cleanPrefix), false);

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
    assert.equal(Boolean(member.expandedRows || member.cleanPrefix), true);

    member.outputRevision = 2;
    member.status = "completed";
    member.content = [{ type: "text", text: "line 1\nline 2\nline 3\nline 4\n" }];
    renderBashGroup(group, false, codexTheme, 90, "ctrl+o");
    assert.equal(Boolean(member.expandedRows || member.cleanPrefix), false);
  }

  // Case 3: Invalidated cache scope (`cache.clear()`) does not retain streaming caches in either view.
  {
    const { cache, group, member } = makeMember("b-cleared-scope");
    member.outputRevision = 1;
    member.content = [{ type: "text", text: "line 1\nline 2\n" }];
    renderBashGroup(group, false, codexTheme, 90, "ctrl+o");
    renderBashGroup(group, true, codexTheme, 90, "ctrl+o");
    assert.equal(Boolean(member.expandedRows || member.cleanPrefix), true);

    cache.clear();
    assert.equal(member.cache.active, false);
    renderBashGroup(group, false, codexTheme, 90, "ctrl+o");
    assert.equal(Boolean(member.expandedRows || member.cleanPrefix), false);
    renderBashGroup(group, true, codexTheme, 90, "ctrl+o");
    assert.equal(Boolean(member.expandedRows || member.cleanPrefix), false);
  }
});
