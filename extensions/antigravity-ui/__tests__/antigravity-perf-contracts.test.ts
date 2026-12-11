import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, test } from "vitest";
import type { ExtensionAPI, KeybindingsManager, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { foregroundAnsi, rgbColor, stripTerminalSequences, visibleWidth, type EditorTheme, type TUI } from "@earendil-works/pi-tui";

import type { BashGroup, BashMember } from "../../../shared/ui/bash-groups.js";
import { parseUnifiedPatch, type DiffView } from "../../../shared/ui/native-tools.js";
import type { ReadMember } from "../../../shared/ui/read-groups.js";
import { ToolRenderCache } from "../../../shared/ui/render-cache.js";
import { WorkingActivity } from "../../../shared/ui/working-activity.js";
import { withEnv } from "../../../test-support/env.js";
import {
  parseBashOutput,
  parseBashOutputIncremental,
  renderAntigravityBashGroup,
  type BashIncrementalCleanCache,
} from "../src/bash-layout.js";
import { registerAntigravityToolRenderers } from "../src/discovery-tools.js";
import { AntigravityEditor } from "../src/editor.js";
import { AntigravityFooter } from "../src/footer.js";
import { AntigravityHeader } from "../src/header.js";
import { AG_PRISM, agPaint, rgbFg } from "../src/palette.js";
import { renderAntigravityReadGroup } from "../src/read-layout.js";
import { antigravityTools } from "../src/tools.js";
import { Working, renderAntigravityWorkingLine } from "../src/working.js";

const THEME_PATH = resolve("extensions/antigravity-ui/themes/antigravity-pi.json");
const SGR_RE = /\x1b\[[0-9;]*m/;

const themeModule = await import(
  pathToFileURL(resolve("node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js")).href
) as {
  initTheme: (name?: string, watch?: boolean) => void;
  loadThemeFromPath: (path: string, mode?: "truecolor" | "256color") => Theme;
};

beforeAll(() => {
  themeModule.initTheme("dark", false);
});

afterAll(() => {
  themeModule.initTheme("dark", false);
});

describe("antigravity-ui performance cache and parity contracts", () => {
  test("rgbFg matches pi-tui foregroundAnsi in truecolor/256color and agPaint reflects live theme.fg mutation", () => {
    for (const mode of ["truecolor", "256color"] as const) {
      for (const tuple of Object.values(AG_PRISM)) {
        const expected = `${foregroundAnsi(rgbColor(tuple[0], tuple[1], tuple[2]), mode)}━\x1b[39m`;
        assert.equal(rgbFg(tuple, "━", mode, false), expected);
        assert.equal(rgbFg(tuple, "━", mode, true), "━");
      }
    }

    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor") as Theme & { fg: Theme["fg"] };
    const p1 = agPaint(theme);
    const p2 = agPaint(theme);
    assert.equal(p1, p2, "agPaint should reuse cached painter per (theme, mode, noColor)");

    const origFg = theme.fg.bind(theme);
    theme.fg = ((token, text) => (token === "accent" ? `\x1b[38;2;1;2;3m${text}\x1b[39m` : origFg(token, text))) as Theme["fg"];
    assert.equal(p1.fg("accent", "hi"), "\x1b[38;2;1;2;3mhi\x1b[39m");

    withEnv({ NO_COLOR: "1" }, () => {
      const ncPaint = agPaint(theme);
      assert.equal(ncPaint.noColor, true);
      assert.equal(ncPaint.fg("accent", "hi"), "hi");
      assert.notEqual(ncPaint, p1);
    });
  });

  test("Working caches steady frames, advances running light via suffix cache, and reacts to theme/env changes", () => {
    let now = 1000;
    const activity = new WorkingActivity(() => now);
    activity.start();
    activity.recordStreamDelta(5600);

    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor") as Theme & { fg: Theme["fg"] };
    let interruptKey = "esc";
    const working = new Working(activity, () => theme, () => interruptKey);

    now = 1000;
    const frame0 = working.render(100);
    assert.deepEqual(frame0, [
      renderAntigravityWorkingLine({
        width: 100,
        elapsed: 0,
        streamTokens: 1400,
        rate: activity.label(),
        interruptKey,
        theme,
      }),
    ]);

    // Same 80ms step returns exact cached array reference.
    now = 1040;
    assert.equal(working.render(100), frame0);

    // Next 80ms step advances running light while matching cold render byte-for-byte.
    now = 1080;
    const frame1 = working.render(100);
    assert.notDeepEqual(frame1, frame0);
    assert.deepEqual(frame1, [
      renderAntigravityWorkingLine({
        width: 100,
        elapsed: 80,
        streamTokens: 1400,
        rate: activity.label(),
        interruptKey,
        theme,
      }),
    ]);

    // Narrow fallback stays within width for every width from 10..120.
    for (let w = 10; w <= 120; w += 7) {
      const line = working.render(w)[0]!;
      assert.ok(visibleWidth(line) <= w, `working overflow at width=${w}`);
    }

    // Single-token monkey-patch invalidates live without manual invalidate().
    const origFg = theme.fg.bind(theme);
    theme.fg = ((token, text) => (token === "accent" ? `\x1b[38;2;9;8;7m${text}\x1b[39m` : origFg(token, text))) as Theme["fg"];
    const patched = working.render(100);
    assert.ok(patched[0]!.includes("38;2;9;8;7"));

    withEnv({ NO_COLOR: "1" }, () => {
      const nc = working.render(100);
      assert.equal(SGR_RE.test(nc[0]!), false);
    });

    withEnv({ REDUCED_MOTION: "1" }, () => {
      const rm = working.render(100);
      assert.ok(stripTerminalSequences(rm[0]!).includes("▴"));
    });

    interruptKey = "ctrl+c";
    assert.ok(stripTerminalSequences(working.render(100)[0]!).includes("ctrl+c"));
  });

  test("AntigravityEditor frame and divider caches invalidate on state, thinking, usage, theme, and NO_COLOR changes", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor") as Theme & { fg: Theme["fg"] };
    let thinking = "medium";
    let usage = { tokens: 12_000, contextWindow: 200_000, percent: 6 };
    const tuiStub = {
      requestRender() {},
      getShowHardwareCursor: () => false,
      terminal: { rows: 40, columns: 100 },
    } as unknown as TUI;
    const editorTheme: EditorTheme = {
      borderColor: (s: string) => s,
      selectList: {
        selectedPrefix: (s: string) => s,
        selectedText: (s: string) => s,
        description: (s: string) => s,
        scrollInfo: (s: string) => s,
        noMatch: (s: string) => s,
      },
    };
    const keybindingsStub = {
      matches: () => false,
      getKeys: () => [],
    } as unknown as KeybindingsManager;

    const editor = new AntigravityEditor(
      tuiStub,
      editorTheme,
      keybindingsStub,
      () => theme,
      undefined,
      undefined,
      {
        getThinkingLevel: () => thinking,
        getContextUsage: () => usage,
      },
    );

    const steadyA = editor.render(100);
    const steadyB = editor.render(100);
    assert.equal(steadyA, steadyB, "steady frame should return cached editor output");

    thinking = "max";
    const maxLines = editor.render(100);
    assert.notEqual(maxLines, steadyA);
    assert.ok(stripTerminalSequences(maxLines[0]!).includes("thinking ▰▰▰▰▰▰ max"));

    usage = { tokens: 150_000, contextWindow: 200_000, percent: 75 };
    const usageLines = editor.render(100);
    assert.ok(stripTerminalSequences(usageLines[usageLines.length - 1]!).includes("75%"));

    editor.setText("line one\nline two");
    const draftLines = editor.render(100);
    assert.ok(stripTerminalSequences(draftLines.join("\n")).includes("line two"));

    const origFg = theme.fg.bind(theme);
    theme.fg = ((token, text) => (token === "border" ? `\x1b[38;2;4;5;6m${text}\x1b[39m` : origFg(token, text))) as Theme["fg"];
    const patchedLines = editor.render(100);
    assert.ok(patchedLines[patchedLines.length - 1]!.includes("38;2;4;5;6"));

    withEnv({ NO_COLOR: "1" }, () => {
      const ncLines = editor.render(100);
      for (const line of ncLines) {
        assert.equal(SGR_RE.test(line), false);
      }
    });
  });

  test("parseBashOutputIncremental matches parseBashOutput and bash layout evicts superseded streaming revisions", () => {
    const chunks = [
      "\x1b[32mbuild started\x1b[0m\n",
      "line with trailing spaces   \n\n\n",
      "\x1b[33mwarning: detail\x1b[0m\n",
      "final output line\n[Showing lines 1-4 of 40. Full output: /tmp/out.log]\nCommand exited with code 2\n",
    ];
    let acc = "";
    let cleanCache: BashIncrementalCleanCache | undefined;
    for (const chunk of chunks) {
      acc += chunk;
      const inc = parseBashOutputIncremental(acc, cleanCache);
      cleanCache = inc.cache;
      assert.deepEqual(inc.parsed, parseBashOutput(acc));
    }

    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor") as Theme & { fg: Theme["fg"] };
    const cache = new ToolRenderCache();
    const member = {
      id: "b1",
      cache: cache.scope(),
      command: "echo hi && ls -la",
      commandRevision: 1,
      outputRevision: 1,
      status: "running" as const,
      content: [{ type: "text", text: "line 1\nline with trailing spaces   " }],
      details: undefined,
    } as unknown as BashMember;
    const group: BashGroup = { members: [member] };

    for (let rev = 1; rev <= 10; rev++) {
      member.outputRevision = rev;
      member.content = [{
        type: "text",
        text: `${Array.from({ length: rev * 5 }, (_, i) => `row ${i + 1} ${"x".repeat(40)}`).join("\n")}\ntrailing space row   `,
      }];
      const rendered = renderAntigravityBashGroup(group, true, theme, 60, "ctrl+o");
      for (const line of rendered) {
        assert.ok(visibleWidth(line) <= 60, `bash expanded overflow at rev=${rev}`);
      }
    }
    // linesForRevision must retain only the latest active revision in the slot.
    assert.equal(cache.stats().layouts.entries, 1);

    // Single-token theme mutation invalidates steady-frame fast path immediately.
    const origFg = theme.fg.bind(theme);
    theme.fg = ((token, text) => (token === "toolOutput" ? `\x1b[38;2;7;8;9m${text}\x1b[39m` : origFg(token, text))) as Theme["fg"];
    const mutated = renderAntigravityBashGroup(group, true, theme, 60, "ctrl+o");
    assert.ok(mutated.join("\n").includes("38;2;7;8;9"));
  });

  test("read layout lazily slices 40 expanded lines and evicts superseded group versions", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    const cache = new ToolRenderCache();
    const bigFile = Array.from({ length: 200 }, (_, i) => `const line_${i + 1} = ${i + 1};`).join("\n");
    const groupObj: { members: ReadMember[]; version: number } = { members: [], version: 1 };
    const rawMember = {
      id: "r-big",
      cache: cache.scope(),
      path: "src/large.ts",
      fullPath: "/repo/src/large.ts",
      status: "completed" as const,
      content: [{ type: "text", text: bigFile }],
      revision: 1,
      group: groupObj,
    };
    const member = rawMember as unknown as ReadMember;
    groupObj.members.push(member);

    const expanded = renderAntigravityReadGroup(member, true, theme, 80, "ctrl+o");
    const plain = expanded.map(stripTerminalSequences).join("\n");
    assert.match(plain, /\b40\s+const line_40 = 40;/);
    assert.doesNotMatch(plain, /const line_41 = 41;/);
    assert.match(plain, /… \+160 lines/);

    groupObj.version = 2;
    rawMember.revision = 2;
    renderAntigravityReadGroup(member, true, theme, 80, "ctrl+o");
    assert.equal(cache.stats().layouts.entries, 1);
  });

  test("discovery and PowerShell renderers respect linesAlreadyFit width bounds and stream incrementally", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    let resolver: ((toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined) | undefined;
    const piStub = {
      registerToolRenderer(fn: typeof resolver) {
        resolver = fn;
      },
    } as unknown as ExtensionAPI;
    registerAntigravityToolRenderers(piStub, () => undefined);
    assert.ok(resolver);

    const ps = resolver!("powershell", () => undefined)!;
    const state: Record<string, unknown> = {};
    const callCtx = { state, outputPad: 1, executionStarted: true, isError: false } as Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
    const callComp = ps.renderCall!({ command: "Get-ChildItem -Recurse | Select-Object Name" }, theme, callCtx);
    const resCtx = { state, outputPad: 1, executionStarted: true, isError: false } as Parameters<NonNullable<ToolRenderers["renderResult"]>>[3];

    let acc = "";
    let resComp: ReturnType<NonNullable<ToolRenderers["renderResult"]>> | undefined;
    for (let i = 1; i <= 5; i++) {
      acc += `entry_${i}_${"a".repeat(90)}\n`;
      resComp = ps.renderResult!(
        { content: [{ type: "text", text: acc }], details: {} },
        { expanded: true, isPartial: i < 5 },
        theme,
        { ...resCtx, lastComponent: resComp },
      );
      for (const w of [40, 80, 100]) {
        for (const line of callComp.render(w)) assert.ok(visibleWidth(line) <= w);
        for (const line of resComp.render(w)) assert.ok(visibleWidth(line) <= w);
      }
    }
  });

  test("AntigravityFooter and AntigravityHeader react to live theme mutation and NO_COLOR without manual invalidate", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor") as Theme & { fg: Theme["fg"] };
    let bashMode = false;
    const footer = new AntigravityFooter({
      cwd: "/Users/demo/repo",
      home: "/Users/demo",
      getModelId: () => "gpt-5.4",
      getThinkingLevel: () => "high",
      getContextUsage: () => undefined,
      getBranch: () => "main",
      isBashMode: () => bashMode,
      getKeybindings: () => ({
        getKeys: (action: string) => (action === "app.thinking.cycle" ? ["shift+tab"] : action === "app.tools.expand" ? ["ctrl+o"] : []),
      } as unknown as Pick<KeybindingsManager, "getKeys">),
      getExtensionStatuses: () => new Map(),
      getTheme: () => theme,
    });
    const header = new AntigravityHeader({
      version: "1.9.1",
      cwd: "/Users/demo/repo",
      home: "/Users/demo",
      getModelId: () => "gpt-5.4",
      getThinkingLevel: () => "high",
      getBranch: () => "main",
      getTheme: () => theme,
    });

    const f1 = footer.render(100);
    const h1 = header.render(100);
    assert.ok(stripTerminalSequences(f1[0]!).includes("Thinking"));
    assert.equal(h1.length, 5);

    bashMode = true;
    assert.ok(stripTerminalSequences(footer.render(100)[0]!).includes("Run in shell"));

    const origFg = theme.fg.bind(theme);
    theme.fg = ((token, text) => (token === "text" ? `\x1b[38;2;11;22;33m${text}\x1b[39m` : origFg(token, text))) as Theme["fg"];
    assert.ok(footer.render(100)[0]!.includes("38;2;11;22;33"));
    assert.ok(header.render(100).join("\n").includes("38;2;11;22;33"));

    withEnv({ NO_COLOR: "1" }, () => {
      assert.equal(SGR_RE.test(footer.render(100)[0]!), false);
      for (const line of header.render(100)) assert.equal(SGR_RE.test(line), false);
    });
  });

  test("incremental expanded bash streaming and resize parity matches fresh cold render byte-for-byte", () => {
    const theme = themeModule.loadThemeFromPath(THEME_PATH, "truecolor");
    const lightPath = resolve("node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/light.json");
    const light = themeModule.loadThemeFromPath(lightPath, "truecolor");

    const chunks = [
      "line 1 short",
      "line 2 with \x1b[32mansi\x1b[0m and enough text to wrap cleanly when width drops to 60 columns",
      "Command exited with code 0",
      "more output proving mid-stream metadata-like line is preserved",
      "trailing line without final newline",
    ];

    const streamCache = new ToolRenderCache();
    const streamMember = {
      id: "b-stream",
      cache: streamCache.scope(),
      command: "pnpm test",
      commandRevision: 1,
      outputRevision: 0,
      status: "running" as const,
      content: [] as Array<{ type: string; text: string }>,
      details: undefined,
    } as unknown as BashMember;
    const streamGroup: BashGroup = { members: [streamMember] };

    let acc = "";
    for (let i = 0; i < chunks.length; i++) {
      acc = acc ? `${acc}\n${chunks[i]!}` : chunks[i]!;
      streamMember.outputRevision = i + 1;
      streamMember.content = [{ type: "text", text: acc }];

      for (const [activeTheme, width] of [[theme, 120], [theme, 100], [theme, 60], [light, 60], [theme, 120]] as const) {
        const streamed = renderAntigravityBashGroup(streamGroup, true, activeTheme, width, "ctrl+o");
        const coldMember = {
          ...streamMember,
          id: `b-cold-${i}-${width}`,
          cache: new ToolRenderCache().scope(),
        } as unknown as BashMember;
        const cold = renderAntigravityBashGroup({ members: [coldMember] }, true, activeTheme, width, "ctrl+o");
        assert.deepEqual(streamed, cold, `bash parity mismatch at chunk=${i}, width=${width}`);
      }
    }
  });

  test("renderAntigravityDiff width-independent prep cache stays byte-identical across resizes, theme switches, and mutations", () => {
    const dark = themeModule.loadThemeFromPath(THEME_PATH, "truecolor") as Theme & { fg: Theme["fg"] };
    const lightPath = resolve("node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/light.json");
    const light = themeModule.loadThemeFromPath(lightPath, "truecolor");

    const patch = [
      "--- a/src/sample.ts",
      "+++ b/src/sample.ts",
      "@@ -1,4 +1,5 @@",
      " export function greet(name: string): string {",
      "-  return `hello ${name}`;",
      "+  const normalized = name.trim() || \"world\";",
      "+  return `hello ${normalized} with an intentionally long diff line that wraps at narrower terminal widths`;",
      " }",
    ].join("\n");

    const allLines = parseUnifiedPatch(patch);
    const makeView = (theme: Theme, width: number, expanded: boolean, freshLines = false): DiffView => {
      const lines = freshLines ? parseUnifiedPatch(patch) : allLines;
      return {
        tool: "edit",
        path: "src/sample.ts",
        visible: expanded ? lines : lines.slice(0, 6),
        allLines: lines,
        collapsedLimit: 6,
        highlighted: [],
        stats: { added: 2, removed: 1 },
        pureAddition: false,
        expanded,
        theme,
        width,
        expandKeys: "ctrl+o",
      };
    };

    for (const expanded of [false, true]) {
      for (const activeTheme of [dark, light, dark]) {
        for (const width of [120, 100, 80, 50]) {
          const cached = antigravityTools.diff(makeView(activeTheme, width, expanded, false));
          const cold = antigravityTools.diff(makeView(activeTheme, width, expanded, true));
          assert.deepEqual(cached, cold, `diff parity mismatch expanded=${expanded} width=${width}`);
        }
      }
    }

    withEnv({ NO_COLOR: "1" }, () => {
      const nc = antigravityTools.diff(makeView(dark, 80, true, false));
      for (const line of nc) {
        assert.equal(SGR_RE.test(line), false, "NO_COLOR diff must emit zero SGR sequences");
      }
    });

    const origFg = dark.fg.bind(dark);
    dark.fg = ((token, text) => (token === "toolDiffAdded" ? `\x1b[38;2;1;9;2m${text}\x1b[39m` : origFg(token, text))) as Theme["fg"];
    const mutated = antigravityTools.diff(makeView(dark, 100, true, false));
    assert.ok(mutated.join("\n").includes("38;2;1;9;2"));
  });
});
