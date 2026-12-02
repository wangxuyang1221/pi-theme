import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeEach, describe, test, vi } from "vitest";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";

import type { ReadMember, ReadRow } from "../../../shared/ui/read-groups.js";
import { ToolRenderCache } from "../../../shared/ui/render-cache.js";
import type { FooterOptions } from "../../../shared/ui/ui-options.js";
import { loadAllHighlightLanguages } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/utils/syntax-highlight.js";

const spies = vi.hoisted(() => ({ highlight: 0, highlightByLang: {} as Record<string, number>, footer: 0 }));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...actual,
    highlightCode: (code: string, lang?: string) => {
      spies.highlight++;
      const key = lang ?? "";
      spies.highlightByLang[key] = (spies.highlightByLang[key] ?? 0) + 1;
      return actual.highlightCode(code, lang);
    },
  };
});

vi.mock("../src/claude-components.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/claude-components.js")>();
  return {
    ...actual,
    renderClaudeFooter: (input: Parameters<typeof actual.renderClaudeFooter>[0]) => {
      spies.footer++;
      return actual.renderClaudeFooter(input);
    },
  };
});

const { renderClaudeReadGroup } = await import("../src/claude-tools.js");
const { ClaudeFooter } = await import("../src/footer.js");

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
const themeDir = mkdtempSync(join(tmpdir(), "claude-render-cache-"));
let themeFiles = 0;

/** Load the Claude theme with optional single-token overrides and make it the active Pi theme. */
function activateTheme(overrides: Record<string, string> = {}, mode: "truecolor" | "256color" = "truecolor"): Theme {
  const file = join(themeDir, `theme-${themeFiles++}.json`);
  writeFileSync(file, JSON.stringify({ ...PALETTE, colors: { ...PALETTE.colors, ...overrides } }));
  const loaded = themeModule.loadThemeFromPath(file, mode);
  themeModule.setThemeInstance(loaded);
  return loaded;
}

afterAll(() => {
  themeModule.initTheme("dark", false);
  rmSync(themeDir, { recursive: true, force: true });
});

beforeEach(() => {
  spies.highlight = 0;
  spies.highlightByLang = {};
  spies.footer = 0;
});

// ---------------------------------------------------------------------------
// Read group fixtures
// ---------------------------------------------------------------------------

type RowSpec = Partial<Omit<ReadRow, "cache" | "id">>;
const text = (value: string) => [{ type: "text", text: value }];

const TS_SOURCE = Array.from({ length: 60 }, (_, i) => (i % 3 === 0
  ? `// comment ${i} with a fairly long tail so narrow widths truncate it ...............................`
  : i % 3 === 1
    ? `export const value${i}: string = "literal ${i}"; function f${i}() { return ${i} + 1; }`
    : `  if (value${i - 1}) { console.log(\`template \${value${i - 1}}\`); }`)).join("\n");

const TRUNCATED_BODY = Array.from({ length: 50 }, (_, i) => `const t${i} = ${i};`).join("\n");
const TRUNCATED_NOTICE = "[Showing lines 1-50 of 200 (50.0KB limit). Use offset=51 to continue.]";
const SLICE_BODY = Array.from({ length: 5 }, (_, i) => `let s${i} = "slice";`).join("\n");

const FIXTURES: Record<string, RowSpec> = {
  ts: { path: "src/retry.ts", content: text(TS_SOURCE) },
  plain: { path: "notes/README", content: text("alpha\nbeta\ngamma\n") },
  truncated: {
    path: "src/big.ts",
    content: text(`${TRUNCATED_BODY}\n\n${TRUNCATED_NOTICE}`),
    details: { truncation: { truncated: true, content: TRUNCATED_BODY, outputLines: 50, firstLineExceedsLimit: false } } as ReadRow["details"],
  },
  slice: {
    path: "src/slice.ts",
    offset: 10,
    limit: 5,
    content: text(`${SLICE_BODY}\n\n[100 more lines in file. Use offset=15 to continue.]`),
  },
  firstLine: {
    path: "data/huge.json",
    content: text("[Line 1 is 80.0KB, exceeds 50.0KB limit. Use bash: head -c 50000 data/huge.json]"),
    details: { truncation: { truncated: true, firstLineExceedsLimit: true } } as ReadRow["details"],
  },
  failed: { path: "src/missing.ts", status: "failed", content: text("ENOENT: no such file or directory, open 'src/missing.ts'") },
  interrupted: { path: "src/aborted.ts", status: "failed", content: text("Operation aborted") },
  image: {
    path: "assets/logo.png",
    content: [{ type: "image" }],
    details: { imageUnsupportedByModel: "text-only-model" } as ReadRow["details"],
  },
  running: { path: "src/later.ts", status: "running" },
};

function makeGroup(cache: ToolRenderCache, specs: readonly RowSpec[]): ReadMember {
  const members: ReadMember[] = [];
  const group = { members, version: 0 };
  specs.forEach((spec, index) => {
    members.push({
      id: `read-${index}`,
      cache: cache.scope(),
      path: "",
      fullPath: spec.path ?? "",
      status: "completed",
      revision: 0,
      group,
      ...spec,
    } as ReadMember);
  });
  return members[0]!;
}

const SCENARIOS: Record<string, readonly RowSpec[]> = {
  "single ts": [FIXTURES.ts!],
  "single plain": [FIXTURES.plain!],
  "single truncated": [FIXTURES.truncated!],
  "single offset/limit slice": [FIXTURES.slice!],
  "single first line exceeds limit": [FIXTURES.firstLine!],
  "single failed": [FIXTURES.failed!],
  "single interrupted": [FIXTURES.interrupted!],
  "single image": [FIXTURES.image!],
  "single running": [FIXTURES.running!],
  "multi completed": [FIXTURES.ts!, FIXTURES.truncated!, FIXTURES.slice!, FIXTURES.firstLine!, FIXTURES.failed!, FIXTURES.interrupted!, FIXTURES.image!],
  "multi running": [FIXTURES.plain!, FIXTURES.running!, FIXTURES.ts!],
};

/** Render every scenario/expanded/width combination through one cache-owning set of members. */
function renderAll(groups: Record<string, ReadMember>, theme: Theme, widths: readonly number[], expandKeys = "ctrl+o"): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [name, member] of Object.entries(groups)) {
    for (const expanded of [false, true]) {
      for (const width of widths) {
        out[`${name} expanded=${expanded} width=${width}`] = renderClaudeReadGroup(member, expanded, theme, width, expandKeys);
      }
    }
  }
  return out;
}

function mountAll(cache: ToolRenderCache): Record<string, ReadMember> {
  return Object.fromEntries(Object.entries(SCENARIOS).map(([name, specs]) => [name, makeGroup(cache, specs)]));
}

/** An uncached oracle: a brand new render cache for every single render call. */
function freshAll(theme: Theme, widths: readonly number[], expandKeys = "ctrl+o"): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [name, specs] of Object.entries(SCENARIOS)) {
    for (const expanded of [false, true]) {
      for (const width of widths) {
        out[`${name} expanded=${expanded} width=${width}`] = renderClaudeReadGroup(makeGroup(new ToolRenderCache(), specs), expanded, theme, width, expandKeys);
      }
    }
  }
  return out;
}

describe("renderClaudeReadGroup render cache", () => {
  test("resize 120 -> 100 -> 120 reuses highlighted lines and matches uncached renders", () => {
    const theme = activateTheme();
    const cache = new ToolRenderCache();
    const member = makeGroup(cache, [FIXTURES.ts!]);

    const first = renderClaudeReadGroup(member, true, theme, 120);
    assert.equal(spies.highlightByLang.typescript, 45, "the first expanded render highlights the 45 visible lines once");
    const narrow = renderClaudeReadGroup(member, true, theme, 100);
    const wide = renderClaudeReadGroup(member, true, theme, 120);
    assert.equal(spies.highlightByLang.typescript, 45, "width changes must reuse cached highlighted lines");
    assert.deepEqual(wide, first);

    const stats = cache.stats().layouts;
    renderClaudeReadGroup(member, true, theme, 100);
    renderClaudeReadGroup(member, true, theme, 120);
    assert.equal(cache.stats().layouts.misses, stats.misses, "steady resizes hit the per-width layout cache");

    assert.deepEqual(narrow, renderClaudeReadGroup(makeGroup(new ToolRenderCache(), [FIXTURES.ts!]), true, theme, 100));
    assert.deepEqual(wide, renderClaudeReadGroup(makeGroup(new ToolRenderCache(), [FIXTURES.ts!]), true, theme, 120));
  });

  test("returned lines are copies that callers cannot use to corrupt the cache", () => {
    const theme = activateTheme();
    const member = makeGroup(new ToolRenderCache(), [FIXTURES.ts!]);
    const first = renderClaudeReadGroup(member, false, theme, 90);
    const snapshot = first.slice();
    first.push("corrupted");
    first[0] = "corrupted";
    assert.deepEqual(renderClaudeReadGroup(member, false, theme, 90), snapshot);
  });

  test("cached renders match uncached renders for every scenario across widths and expand keys", () => {
    const theme = activateTheme();
    const widths = [120, 100, 40, 120];
    const groups = mountAll(new ToolRenderCache());
    for (const keys of ["ctrl+o", "", "f2"]) {
      const cached = renderAll(groups, theme, widths, keys);
      const again = renderAll(groups, theme, widths, keys);
      const fresh = freshAll(theme, widths, keys);
      assert.deepEqual(cached, fresh, `first pass parity for expandKeys=${JSON.stringify(keys)}`);
      assert.deepEqual(again, fresh, `cached pass parity for expandKeys=${JSON.stringify(keys)}`);
    }
  });

  test("record updates that bump the revision invalidate cached source and layout", () => {
    const theme = activateTheme();
    const cache = new ToolRenderCache();
    const member = makeGroup(cache, [FIXTURES.running!]) as ReadMember & { -readonly [K in keyof ReadRow]: ReadRow[K] };
    const before = renderClaudeReadGroup(member, true, theme, 100);
    Object.assign(member, { status: "completed", content: text(TS_SOURCE), revision: member.revision + 1 });
    const after = renderClaudeReadGroup(member, true, theme, 100);
    assert.notDeepEqual(after, before);
    const expected = makeGroup(new ToolRenderCache(), [{ path: FIXTURES.running!.path, content: text(TS_SOURCE) }]);
    assert.deepEqual(after, renderClaudeReadGroup(expected, true, theme, 100));
  });

  test("lazy grammar loading invalidates unhighlighted read fallback for sql and embedded html", async () => {
    const theme = activateTheme({}, "truecolor");
    const cache = new ToolRenderCache();
    const sqlSpec = { path: "query.sql", content: text("SELECT 1;") };
    const jsHtmlSpec = { path: "view.js", content: text('const el = <b class="x">ok</b>;') };
    const sqlMember = makeGroup(cache, [sqlSpec]);
    const jsMember = makeGroup(cache, [jsHtmlSpec]);
    const sqlBefore = renderClaudeReadGroup(sqlMember, true, theme, 100);
    const jsBefore = renderClaudeReadGroup(jsMember, true, theme, 100);

    await loadAllHighlightLanguages();

    const sqlAfter = renderClaudeReadGroup(sqlMember, true, theme, 100);
    const sqlFresh = renderClaudeReadGroup(makeGroup(new ToolRenderCache(), [sqlSpec]), true, theme, 100);
    assert.deepEqual(sqlAfter, sqlFresh);
    assert.notDeepEqual(sqlAfter, sqlBefore, "mounted sql read must pick up colors once the sql grammar loads");

    const jsAfter = renderClaudeReadGroup(jsMember, true, theme, 100);
    const jsFresh = renderClaudeReadGroup(makeGroup(new ToolRenderCache(), [jsHtmlSpec]), true, theme, 100);
    assert.deepEqual(jsAfter, jsFresh);
    assert.notDeepEqual(jsAfter, jsBefore, "mounted js embedded html must update once xml grammar loads");

    // Unsupported languages (e.g. .tf / hcl) still hit layout and highlight caches across resizes.
    const tfContent = Array.from({ length: 45 }, (_, i) => `resource "null_resource" "item_${i}" {}`).join("\n");
    const tfMember = makeGroup(new ToolRenderCache(), [{ path: "main.tf", content: text(tfContent) }]);
    spies.highlight = 0;
    const tf120 = renderClaudeReadGroup(tfMember, true, theme, 120);
    const tf100 = renderClaudeReadGroup(tfMember, true, theme, 100);
    const tf120Again = renderClaudeReadGroup(tfMember, true, theme, 120);
    assert.equal(spies.highlight, 45, "unsupported language fallback must still reuse cached highlights across resizes");
    assert.deepEqual(tf120Again, tf120);
    assert.ok(tf100.length > 0);
  });

  // Every color renderClaudeReadGroup paints directly or through Pi's syntax highlighter.
  const READ_TOKENS = [
    "accent", "success", "error", "warning", "text", "dim", "muted", "toolOutput", "toolDiffContext",
    "syntaxComment", "syntaxKeyword", "syntaxFunction", "syntaxVariable", "syntaxString", "syntaxNumber",
    "syntaxType", "syntaxOperator", "syntaxPunctuation", "toolDiffAdded", "toolDiffRemoved", "mdCodeBlock",
  ] as const;
  // Tokens these fixtures visibly exercise in each color mode, so parity cannot pass vacuously.
  const EXERCISED: Record<"truecolor" | "256color", readonly string[]> = {
    truecolor: ["success", "error", "warning", "text", "dim", "muted", "toolOutput", "toolDiffContext",
      "syntaxComment", "syntaxKeyword", "syntaxString"],
    "256color": ["accent", "success", "error", "warning", "text", "dim", "muted", "toolOutput"],
  };

  for (const mode of ["truecolor", "256color"] as const) {
    test.each(READ_TOKENS)(`${mode}: replacing only %s keeps mounted renders equal to fresh renders`, (token) => {
      const widths = [120, 100];
      const base = activateTheme({}, mode);
      const groups = mountAll(new ToolRenderCache());
      const baseline = renderAll(groups, base, widths);

      const recolored = activateTheme({ [token]: "#123456" }, mode);
      const mounted = renderAll(groups, recolored, widths);
      const fresh = freshAll(recolored, widths);
      assert.deepEqual(mounted, fresh, `mounted view must follow ${token}`);
      if (EXERCISED[mode].includes(token)) {
        assert.notDeepEqual(fresh, baseline, `fixtures must exercise ${token}`);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// ClaudeFooter
// ---------------------------------------------------------------------------

describe("ClaudeFooter render cache", () => {
  interface FooterState {
    modelId: string | undefined;
    thinking: string;
    branch: string | null;
    contextPercent: number | undefined;
    rate: string | undefined;
    bashMode: boolean;
    status: string | undefined;
    bindings: Record<string, string[]>;
    theme: Theme;
  }

  function initialState(): FooterState {
    return {
      modelId: "claude-opus",
      thinking: "high",
      branch: "main",
      contextPercent: 30,
      rate: "≈120 t/s",
      bashMode: false,
      status: "Indexing workspace",
      bindings: { "app.thinking.cycle": ["shift+tab"], "app.interrupt": ["escape"] },
      theme: activateTheme(),
    };
  }

  function footerOptions(state: FooterState): FooterOptions {
    const keys = { getKeys: (id: string) => state.bindings[id] ?? [] } as unknown as KeybindingsManager;
    return {
      cwd: "/repo",
      getModelId: () => state.modelId,
      getThinkingLevel: () => state.thinking,
      getBranch: () => state.branch,
      // Fresh objects every frame, as hosts typically return.
      getContextUsage: () => (state.contextPercent === undefined ? undefined : { percent: state.contextPercent }),
      getExtensionStatuses: () => new Map(state.status === undefined ? [] : [["status", state.status]]),
      getRate: () => state.rate,
      isBashMode: () => state.bashMode,
      getKeybindings: () => keys,
      getTheme: () => state.theme,
    };
  }

  function freshFooter(state: FooterState, width: number): string[] {
    return new ClaudeFooter(footerOptions(state)).render(width);
  }

  test("steady frames render once and return equal copies", () => {
    const state = initialState();
    const footer = new ClaudeFooter(footerOptions(state));
    const first = footer.render(110);
    for (let frame = 0; frame < 50; frame++) assert.deepEqual(footer.render(110), first);
    assert.equal(spies.footer, 1);

    const copy = footer.render(110);
    copy.push("corrupted");
    assert.deepEqual(footer.render(110), first);
  });

  const CHANGES: Array<[string, (state: FooterState) => void]> = [
    ["modelId", state => { state.modelId = "claude-sonnet"; }],
    ["missing modelId", state => { state.modelId = undefined; }],
    ["thinking", state => { state.thinking = "off"; }],
    ["branch", state => { state.branch = "feature/cache"; }],
    ["no branch", state => { state.branch = null; }],
    ["contextPercent", state => { state.contextPercent = 95; }],
    ["no context", state => { state.contextPercent = undefined; }],
    ["rate", state => { state.rate = "-- t/s"; }],
    ["bashMode", state => { state.bashMode = true; }],
    ["status", state => { state.status = "\x1b[31mSyncing\x1b[0m\nremote"; }],
    ["no status", state => { state.status = undefined; }],
    ["thinking keybinding in place", state => { state.bindings["app.thinking.cycle"] = ["f4"]; }],
    ["interrupt keybinding in place", state => { state.bashMode = true; state.bindings["app.interrupt"] = []; }],
    ["theme replacement", state => { state.theme = activateTheme({ muted: "#123456" }); }],
    ["256color theme", state => { state.theme = activateTheme({}, "256color"); }],
  ];

  test.each(CHANGES)("re-renders when %s changes", (_name, change) => {
    const state = initialState();
    const footer = new ClaudeFooter(footerOptions(state));
    const before = footer.render(110);
    change(state);
    const after = footer.render(110);
    assert.equal(spies.footer, 2, "the changed input must miss the cache");
    assert.notDeepEqual(after, before);
    assert.deepEqual(after, freshFooter(state, 110));
  });

  test("re-renders when the width changes", () => {
    const state = initialState();
    const footer = new ClaudeFooter(footerOptions(state));
    footer.render(110);
    const narrow = footer.render(70);
    assert.equal(spies.footer, 2);
    assert.deepEqual(narrow, freshFooter(state, 70));
  });

  for (const token of ["dim", "muted", "warning", "error", "accent", "bashMode"]) {
    test(`follows a single ${token} color change behind a stable theme reference`, () => {
      activateTheme();
      const state = { ...initialState(), theme: themeModule.theme, contextPercent: token === "error" ? 95 : token === "warning" ? 80 : 30 };
      state.bashMode = token === "bashMode";
      const footer = new ClaudeFooter(footerOptions(state));
      // Live Pi theme proxy: the reference stays the same while the active theme changes.
      const mode = token === "accent" || token === "bashMode" ? "256color" : "truecolor";
      activateTheme({}, mode);
      const before = footer.render(110);
      activateTheme({ [token]: "#123456" }, mode);
      const after = footer.render(110);
      assert.notDeepEqual(after, before, `${token} must be visible in the footer fixture`);
      assert.deepEqual(after, freshFooter(state, 110));
    });
  }

  test("invalidate() clears the cached frame", () => {
    const state = initialState();
    const footer = new ClaudeFooter(footerOptions(state));
    const first = footer.render(110);
    footer.render(110);
    assert.equal(spies.footer, 1);
    footer.invalidate();
    assert.deepEqual(footer.render(110), first);
    assert.equal(spies.footer, 2);
  });
});
