import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  AssistantMessageComponent,
  SessionManager,
  ToolExecutionComponent,
  UserMessageComponent,
  createEventBus,
  generateDiffString,
  generateUnifiedPatch,
  getMarkdownTheme,
} from "@earendil-works/pi-coding-agent";

export const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
export const BENCH_HOME = "/Users/bench";
export const BENCH_CWD = "/Users/bench/workspace/pi-ext";
export const BASE_EPOCH_MS = 1_700_000_000_000;

export const THEME_SPECS = [
  {
    id: "codex-ui",
    themeName: "codex-pi",
    distPath: resolve(REPO_ROOT, "extensions/codex-ui/dist/index.js"),
    themePath: resolve(REPO_ROOT, "extensions/codex-ui/themes/codex-pi.json"),
  },
  {
    id: "claude-code-ui",
    themeName: "claude-code",
    distPath: resolve(REPO_ROOT, "extensions/claude-code-ui/dist/index.js"),
    themePath: resolve(REPO_ROOT, "extensions/claude-code-ui/themes/claude-code.json"),
  },
  {
    id: "antigravity-ui",
    themeName: "antigravity-pi",
    distPath: resolve(REPO_ROOT, "extensions/antigravity-ui/dist/index.js"),
    themePath: resolve(REPO_ROOT, "extensions/antigravity-ui/themes/antigravity-pi.json"),
  },
];

const LIGHT_THEME_PATH = resolve(
  REPO_ROOT,
  "node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/light.json",
);
const THEME_MODULE_URL = pathToFileURL(
  resolve(REPO_ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js"),
).href;
const HIGHLIGHT_MODULE_URL = pathToFileURL(
  resolve(REPO_ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/utils/syntax-highlight.js"),
).href;

const INLINE_SKILLS_PROBE = "pi-ext/inline-skills/probe";
const SERVICE_TIER_PROBE = "pi-ext/service-tier/probe";
const KNOWN_SKILLS = new Set([
  "verify-pi-codex-ui",
  "verify-pi-claude-code-ui",
  "verify-pi-antigravity-ui",
  "refactor",
  "review",
  "deploy",
  "benchmark",
]);
const SKILL_MENTION_RE = /(?:^|[\s([{"'`])(\$[a-z][a-z0-9-]*)/g;

/** Deterministic virtual clock decoupled from process.hrtime.bigint() measurements. */
export class VirtualClock {
  constructor(baseEpochMs = BASE_EPOCH_MS) {
    this.baseEpochMs = baseEpochMs;
    this.elapsedMs = 0;
    this._origDateNow = Date.now;
    this._origPerfNow = performance.now.bind(performance);
    this._installed = false;
  }

  install() {
    if (this._installed) return;
    this._installed = true;
    Date.now = () => this.baseEpochMs + this.elapsedMs;
    performance.now = () => this.elapsedMs;
  }

  uninstall() {
    if (!this._installed) return;
    this._installed = false;
    Date.now = this._origDateNow;
    performance.now = this._origPerfNow;
  }

  reset(ms = 0) {
    this.elapsedMs = ms;
  }

  advance(deltaMs) {
    this.elapsedMs += deltaMs;
  }
}

let cachedThemeModule;
let cachedHighlightLoaded = false;

export async function initHostRuntime() {
  if (!cachedThemeModule) {
    cachedThemeModule = await import(THEME_MODULE_URL);
    cachedThemeModule.initTheme("dark", false);
  }
  if (!cachedHighlightLoaded) {
    const hl = await import(HIGHLIGHT_MODULE_URL);
    if (typeof hl.loadAllHighlightLanguages === "function") {
      await hl.loadAllHighlightLanguages();
    }
    cachedHighlightLoaded = true;
  }
  return cachedThemeModule;
}

export function loadThemeBundle(themeModule, spec) {
  const dark = themeModule.loadThemeFromPath(spec.themePath, "truecolor");
  const light = themeModule.loadThemeFromPath(LIGHT_THEME_PATH, "truecolor");
  return { dark, light };
}

function createBenchKeybindings() {
  const bindings = {
    "app.tools.expand": ["ctrl+o"],
    "app.thinking.cycle": ["shift+tab"],
    "app.thinking.toggle": ["ctrl+t"],
    "app.interrupt": ["escape"],
    "app.message.copy": ["alt+c"],
    "tui.editor.deleteCharBackward": ["backspace"],
    "tui.editor.newLine": ["shift+enter"],
    "tui.input.submit": ["enter"],
  };
  return {
    getKeys(id) {
      return bindings[id] ?? [];
    },
    matches(data, id) {
      if (id === "tui.editor.deleteCharBackward") return data === "\x7f" || data === "\b";
      if (id === "tui.editor.newLine") return data === "\n";
      return false;
    },
  };
}

function createBenchEditorTheme(getTheme) {
  return {
    borderColor: (text) => getTheme().fg("borderMuted", text),
    selectList: {
      selectedPrefix: (text) => getTheme().fg("accent", text),
      selectedText: (text) => getTheme().fg("text", text),
      description: (text) => getTheme().fg("muted", text),
      scrollInfo: (text) => getTheme().fg("dim", text),
      noMatch: (text) => getTheme().fg("muted", text),
    },
  };
}

function createBenchInlineSkillsHandle() {
  const listeners = new Set();
  const skins = new Map();
  const style = { paint: "chip", cjkAutoTrigger: true, showBar: true };
  return {
    protocol: 1,
    version: "0.1.0",
    findMentions(text) {
      if (!text.includes("$")) return [];
      const spans = [];
      SKILL_MENTION_RE.lastIndex = 0;
      let match;
      while ((match = SKILL_MENTION_RE.exec(text)) !== null) {
        const token = match[1];
        const name = token.slice(1);
        if (!KNOWN_SKILLS.has(name)) continue;
        const start = match.index + (match[0].length - token.length);
        spans.push({ start, end: start + token.length, name, manualOnly: false });
      }
      return spans;
    },
    isCjkTriggerContext() {
      return false;
    },
    notifyAutocompleteEscape() {},
    getStyle() {
      return { ...style };
    },
    onStyleChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    registerSkin(skin) {
      skins.set(skin.themeName, skin);
      return () => {
        if (skins.get(skin.themeName) === skin) skins.delete(skin.themeName);
      };
    },
  };
}

function createBenchSpeedHandle(tier = "ultrafast", iconStyle = "nf-md") {
  const listeners = new Set();
  return {
    protocol: 1,
    getActive: () => tier,
    getIconStyle: () => iconStyle,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Deterministic, realistic source & output fixture bank (zero secrets or random data). */
export function buildFixtureBank() {
  const tsOldLines = [];
  const tsNewLines = [];
  for (let i = 1; i <= 96; i++) {
    const base = i % 12 === 0
      ? `  // Synchronize layout state for segment ${i} across narrow and wide viewports`
      : i % 4 === 1
        ? `export function renderSegment${i}(width: number, cache: Map<string, string[]>): string[] {`
        : i % 4 === 2
          ? `  const key = \`seg-\${width}-${i}\`; const hit = cache.get(key); if (hit) return hit;`
          : i % 4 === 3
            ? `  const lines = [\`item=${i} width=\${width} status=ready\`, \`detail=segment-${i}\`];`
            : `  cache.set(key, lines); return lines; }`;
    tsOldLines.push(base);
    if (i === 14 || i === 15 || i === 42 || i === 43 || i === 74 || i === 75 || i === 88) {
      tsNewLines.push(`  const normalized = Math.max(1, Math.floor(width)); // patched line ${i}`);
      tsNewLines.push(`  const revised = \`v2-seg-\${normalized}-${i}\`;`);
    } else if (i === 28 || i === 61) {
      // Removed line in hunk
      continue;
    } else {
      tsNewLines.push(base);
    }
  }
  const tsOld = tsOldLines.join("\n") + "\n";
  const tsNew = tsNewLines.join("\n") + "\n";
  const tsEditDiff = generateDiffString(tsOld, tsNew);
  const tsWritePatch = generateUnifiedPatch("src/render-pipeline.ts", tsOld, tsNew);

  const pyOldLines = [];
  const pyNewLines = [];
  for (let i = 1; i <= 76; i++) {
    const line = i % 5 === 1
      ? `def compute_window_${i}(rows: list[str], width: int) -> tuple[int, list[str]]:`
      : i % 5 === 2
        ? `    """Compute bounded visual slice for block ${i}."""`
        : i % 5 === 3
          ? `    clamped = [row[:width] for row in rows if row]`
          : i % 5 === 4
            ? `    return len(clamped), clamped`
            : "";
    pyOldLines.push(line);
    if (i === 13 || i === 38 || i === 63) {
      pyNewLines.push(`    clamped = [row.rstrip()[:max(1, width)] for row in rows if row.strip()]`);
      pyNewLines.push(`    metrics_count = sum(len(item) for item in clamped)`);
    } else if (i === 24 || i === 53) {
      continue;
    } else {
      pyNewLines.push(line);
    }
  }
  const pyOld = pyOldLines.join("\n") + "\n";
  const pyNew = pyNewLines.join("\n") + "\n";
  const pyEditDiff = generateDiffString(pyOld, pyNew);

  const newModuleLines = Array.from({ length: 64 }, (_, idx) => (
    idx % 4 === 0
      ? `// Generated telemetry helper section ${idx}`
      : idx % 4 === 1
        ? `export interface FrameMetric${idx} { readonly width: number; readonly rows: number; readonly tag: string; }`
        : idx % 4 === 2
          ? `export function formatMetric${idx}(m: FrameMetric${idx}): string { return \`[\${m.tag}] \${m.width}x\${m.rows}\`; }`
          : ""
  ));
  const newModuleContent = newModuleLines.join("\n") + "\n";
  const newModulePatch = generateUnifiedPatch("src/frame-telemetry.ts", "", newModuleContent);

  const readTsBody = tsNewLines.slice(0, 68).join("\n");
  const readPyBody = pyNewLines.slice(0, 56).join("\n");
  const readTruncatedBody = Array.from({ length: 50 }, (_, i) => `export const TOKEN_${i} = "value-${i}-cached";`).join("\n");
  const readSliceBody = Array.from({ length: 18 }, (_, i) => `  case ${i}: return renderRow(${i}, width, theme);`).join("\n");

  // 220+ ANSI lines simulating real test runner / build output
  const bashAnsiLines = [];
  for (let i = 0; i < 224; i++) {
    if (i % 20 === 0) {
      bashAnsiLines.push(`\x1b[1;36m RUN \x1b[0m \x1b[32mv3.2.4\x1b[0m suite-${i / 20}/render-contracts.test.ts`);
    } else if (i % 7 === 0) {
      bashAnsiLines.push(` \x1b[32m✓\x1b[0m extensions/ui/__tests__/suite-${i}.test.ts \x1b[2m(14 tests) \x1b[33m${12 + (i % 35)}ms\x1b[0m`);
    } else if (i % 11 === 0) {
      bashAnsiLines.push(` \x1b[33mWARN\x1b[0m \x1b[38;5;214mcache miss\x1b[0m width=${80 + (i % 3) * 20} component=\x1b[1mToolExecution\x1b[0m row=${i} elapsed=${(i * 0.13).toFixed(2)}ms`);
    } else {
      bashAnsiLines.push(`   \x1b[90m[${String(i).padStart(3, "0")}]\x1b[0m \x1b[34mcheck\x1b[0m diff-folding & ansi-width invariants across dark/light themes (ok=${i})`);
    }
  }
  const bashAnsi220 = bashAnsiLines.join("\n");

  const bashErrorAnsi = [
    "\x1b[1;31mFAIL\x1b[0m extensions/codex-ui/__tests__/render-cache.test.ts > preserves theme fingerprint",
    "\x1b[31mAssertionError: expected '\\u001b[38;2;120;180;255m' to equal '\\u001b[38;2;110;170;245m'\x1b[0m",
    ...Array.from({ length: 42 }, (_, i) => `    \x1b[90mat renderFrame${i} (shared/ui/native-tools.ts:${120 + i}:15)\x1b[0m`),
    "\x1b[31mTest Files  1 failed (42)\x1b[0m",
  ].join("\n");

  const grepLines = Array.from({ length: 68 }, (_, i) => {
    const file = `shared/ui/${["native-tools", "layout", "render-cache", "mcp-tool-renderers", "profile-editor", "bash-groups"][i % 6]}.ts`;
    return `${file}:${40 + i * 7}:  const rendered = fitToWidth(line${i}, safeWidth, { ellipsis: "…" });`;
  }).join("\n");

  const findLines = Array.from({ length: 88 }, (_, i) => {
    const area = ["shared/ui", "extensions/codex-ui/src", "extensions/claude-code-ui/src", "extensions/antigravity-ui/src"][i % 4];
    return `${area}/module-${String(i).padStart(2, "0")}.ts`;
  }).join("\n");

  const lsLines = Array.from({ length: 54 }, (_, i) => (
    i % 5 === 0 ? `dir-${String(i).padStart(2, "0")}/` : `component-${String(i).padStart(2, "0")}.ts`
  )).join("\n");

  const mcpSearchJson = JSON.stringify({
    total_count: 148,
    incomplete_results: false,
    items: Array.from({ length: 16 }, (_, i) => ({
      number: 4200 + i,
      title: `Optimize terminal frame cache invalidation path #${i}`,
      state: i % 3 === 0 ? "closed" : "open",
      labels: ["performance", "tui", i % 2 === 0 ? "cache" : "rendering"],
      author: `contributor-${i}`,
      comments: 3 + i,
      updated_at: `2026-11-${String(10 + (i % 18)).padStart(2, "0")}T12:00:00Z`,
    })),
  }, null, 2);

  const mcpDocsJson = JSON.stringify({
    query: "pi-tui incremental differential rendering and width caching",
    hits: Array.from({ length: 12 }, (_, i) => ({
      id: `doc-${i}`,
      section: `render-pipeline/chapter-${i}`,
      score: +(0.98 - i * 0.03).toFixed(2),
      snippet: `Component.render(width) returns string[] where every visible row obeys visibleWidth(line) <= width without leaking ANSI SGR state across lines (entry ${i}).`,
    })),
  }, null, 2);

  const toolSearchText = JSON.stringify({
    tools: Array.from({ length: 18 }, (_, i) => ({
      name: `mcp__workspace__tool_${i}`,
      description: `Inspect workspace artifact or telemetry series #${i}`,
    })),
  }, null, 2);

  const mcpResourcesText = JSON.stringify({
    resources: Array.from({ length: 14 }, (_, i) => ({
      uri: `docs://pi-ext/guides/topic-${i}.md`,
      name: `Guide Topic ${i}`,
      mimeType: "text/markdown",
    })),
  }, null, 2);

  const assistantMarkdown = (idx) => ({
    thinking: [
      `**Inspecting render pipeline pass ${idx}**`,
      "",
      `First, check whether \`ToolRenderCache\` and \`ResponsiveLinesComponent\` preserve identical ANSI output across widths 80, 100, and 120 for session turn ${idx}.`,
      "",
      "```ts",
      `const key${idx} = \`\${width}:\${theme.name}:\${expanded}\`;`,
      `if (cached && cached.key === key${idx}) return cached.lines;`,
      "```",
    ].join("\n"),
    text: [
      `Completed pass ${idx} over the transcript renderers and verified zero visual drift.`,
      "",
      "| Component | Width 80 | Width 120 | Notes |",
      "| --- | --- | --- | --- |",
      `| Footer | ok | ok | speed badge intact (${idx}) |`,
      `| Diff view | ok | ok | syntax palette synced |`,
      "",
      "```ts",
      `export function verifyPass${idx}(lines: readonly string[], width: number): boolean {`,
      `  return lines.every((line) => line.length >= 0 && width > 0);`,
      "}",
      "```",
    ].join("\n"),
  });

  const userPrompts = [
    "Audit all three Pi UI themes for frame render latency, streaming bursts, and theme switch invalidation.",
    "Run `$verify-pi-codex-ui` and compare diff folding across `shared/ui/native-tools.ts` at widths 80, 100, and 120.",
    "Check why `Footer` and `Working` re-render on every spinner tick when session history grows past 80 entries.",
    "## Checklist\n\n- Verify `NO_COLOR=1` emits zero SGR\n- Verify dark/light switch invalidates syntax caches\n- Confirm cursor APC markers stay intact",
    "检查 `$refactor` 和 `$review` 在中文与英文混合输入时的光标定位和 ANSI 颜色恢复。",
    "Summarize the top hot paths and prove byte-for-byte render equivalence across all three themes.",
  ];

  const typingSequence = [
    ..."Please run $verify-pi-codex-ui on shared/ui/native-tools.ts and ",
    ..."$refactor diff folding ",
    "\x7f", "\x7f", "\x7f", "\x7f", "\x7f", "\x7f", "\x7f", "\x7f",
    ..."caching + $review ",
    "\n",
    ..."检查 $benchmark 渲染与光标稳定性 across 80/100/120 cols ",
    ..."and check $deploy pipeline status! ",
    "\x7f", "\x7f",
    ..."(confirmed ok 1234567890)",
  ];
  // Pad/repeat deterministically to exactly 200 keystrokes
  const keystrokes200 = [];
  let cursor = 0;
  while (keystrokes200.length < 200) {
    keystrokes200.push(typingSequence[cursor % typingSequence.length]);
    cursor++;
  }

  return {
    tsEditDiff,
    pyEditDiff,
    tsWritePatch,
    newModuleContent,
    newModulePatch,
    readTsBody,
    readPyBody,
    readTruncatedBody,
    readSliceBody,
    bashAnsiLines,
    bashAnsi220,
    bashErrorAnsi,
    grepLines,
    findLines,
    lsLines,
    mcpSearchJson,
    mcpDocsJson,
    toolSearchText,
    mcpResourcesText,
    assistantMarkdown,
    userPrompts,
    keystrokes200,
  };
}

/** Create a real Pi ExtensionAPI + ExtensionContext + mounted components for one theme extension. */
export function createThemeSession(extensionFn, spec, themes, themeModule, options = {}) {
  const cwd = BENCH_CWD;
  const sessionManager = SessionManager.inMemory(cwd);
  const events = createEventBus();
  const keybindings = createBenchKeybindings();
  const registeredTools = new Map();
  const toolRenderers = [];
  const markdownTransformers = [];
  const handlers = new Map();
  const commands = new Map();
  const widgets = new Map();
  let activeTheme = themes.dark;
  let thinkingLevel = "high";
  let hiddenThinkingLabel = "";
  let headerComponent;
  let editorComponent;
  let footerComponent;
  let workingComponent;
  let renderRequests = 0;
  const branchListeners = new Set();

  themeModule.setThemeInstance(activeTheme);

  const tui = {
    terminal: { columns: 120, rows: 40 },
    requestRender() {
      renderRequests++;
    },
    getShowHardwareCursor() {
      return false;
    },
  };

  const inlineSkillsHandle = createBenchInlineSkillsHandle();
  const speedHandle = createBenchSpeedHandle("ultrafast", "nf-md");
  events.on(INLINE_SKILLS_PROBE, (payload) => {
    if (payload && !payload.handle) payload.handle = inlineSkillsHandle;
  });
  events.on(SERVICE_TIER_PROBE, (payload) => {
    if (payload && !payload.handle) payload.handle = speedHandle;
  });

  const emitEvent = (name, event, ctx) => {
    const list = handlers.get(name);
    if (!list) return;
    for (const fn of list) fn(event, ctx);
  };

  const model = {
    id: "claude-sonnet-4-5",
    provider: "anthropic",
    api: "anthropic-messages",
    contextWindow: 200_000,
    reasoning: true,
  };

  const footerData = {
    getGitBranch: () => "perf/themes-extreme",
    onBranchChange: (cb) => {
      branchListeners.add(cb);
      return () => branchListeners.delete(cb);
    },
    getExtensionStatuses: () => new Map([
      ["\tpi-ext/service-tier", "ultrafast"],
      ["bench", "ready"],
    ]),
  };

  const themeRegistry = new Map([
    [spec.themeName, themes.dark],
    ["dark", themes.dark],
    ["light", themes.light],
  ]);

  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd,
    model,
    sessionManager,
    isIdle: () => true,
    hasPendingMessages: () => false,
    getSystemPrompt: () => "",
    getContextUsage() {
      const entries = sessionManager.buildContextEntries();
      const tokens = Math.min(180_000, 14_200 + entries.length * 980);
      return {
        tokens,
        contextWindow: model.contextWindow,
        percent: Math.round((tokens / model.contextWindow) * 100),
      };
    },
    ui: {
      get theme() {
        return activeTheme;
      },
      getAllThemes: () => [...themeRegistry.values()],
      getTheme: (name) => themeRegistry.get(name),
      setTheme(next) {
        const resolved = typeof next === "string" ? themeRegistry.get(next) : next;
        if (!resolved) return { success: false, error: `Unknown theme: ${String(next)}` };
        activeTheme = resolved;
        themeModule.setThemeInstance(resolved);
        return { success: true };
      },
      notify() {},
      onTerminalInput: () => () => {},
      setStatus() {},
      setWorkingMessage() {},
      setWorkingVisible() {},
      setWorkingIndicator() {},
      setHiddenThinkingLabel(label) {
        hiddenThinkingLabel = label ?? "";
      },
      setWidget(key, factory) {
        if (!factory) {
          widgets.delete(key);
          workingComponent = undefined;
          return;
        }
        const comp = typeof factory === "function" ? factory(tui, activeTheme) : factory;
        widgets.set(key, comp);
        if (key.includes("working")) workingComponent = comp;
      },
      setFooter(factory) {
        footerComponent = factory(tui, activeTheme, footerData);
      },
      setHeader(factory) {
        headerComponent = factory(tui, activeTheme);
      },
      setTitle() {},
      pasteToEditor() {},
      setEditorText(text) {
        editorComponent?.setText(text);
      },
      getEditorText() {
        return editorComponent?.getText?.() ?? "";
      },
      addAutocompleteProvider() {},
      setEditorComponent(factory) {
        editorComponent = factory(tui, createBenchEditorTheme(() => activeTheme), keybindings);
        if (editorComponent && "focused" in editorComponent) {
          editorComponent.focused = true;
        }
      },
      getEditorComponent() {
        return editorComponent;
      },
      getToolsExpanded: () => false,
      setToolsExpanded() {},
    },
  };

  /** @type {ExtensionAPI} */
  const pi = /** @type {any} */ ({
    events,
    registerTool(tool) {
      registeredTools.set(tool.name, tool);
    },
    registerToolRenderer(resolver) {
      toolRenderers.push(resolver);
    },
    registerMarkdownTransformer(transformer) {
      markdownTransformers.push(transformer);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    getCommands() {
      return [...commands.entries()].map(([name, def]) => ({ name, ...def }));
    },
    getThinkingLevel: () => thinkingLevel,
    setThinkingLevel(level) {
      thinkingLevel = level;
    },
    getSessionName: () => undefined,
    setSessionName() {},
    getFlag: () => undefined,
    registerFlag() {},
    registerShortcut() {},
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  });

  // Activate the real built extension bundle
  extensionFn(pi, options.uiOptions ?? {});

  // Trigger real session_start lifecycle
  emitEvent("session_start", { reason: "startup" }, ctx);

  function resolveToolDefinition(toolName) {
    const base = () => registeredTools.get(toolName);
    const resolveAt = (index) => (
      index < toolRenderers.length
        ? toolRenderers[index](toolName, () => resolveAt(index + 1))
        : base()
    );
    return resolveAt(0);
  }

  function switchTheme(nextTheme) {
    activeTheme = nextTheme;
    themeModule.setThemeInstance(nextTheme);
    headerComponent?.invalidate?.();
    editorComponent?.invalidate?.();
    footerComponent?.invalidate?.();
    workingComponent?.invalidate?.();
  }

  function dispose() {
    emitEvent("agent_settled", {}, ctx);
    footerComponent?.dispose?.();
    emitEvent("session_shutdown", {}, ctx);
    branchListeners.clear();
  }

  return {
    spec,
    pi,
    ctx,
    tui,
    sessionManager,
    markdownTransformers,
    emitEvent,
    resolveToolDefinition,
    switchTheme,
    dispose,
    get header() {
      return headerComponent;
    },
    get editor() {
      return editorComponent;
    },
    get footer() {
      return footerComponent;
    },
    get working() {
      return workingComponent;
    },
    get hiddenThinkingLabel() {
      return hiddenThinkingLabel;
    },
    get activeTheme() {
      return activeTheme;
    },
    get renderRequests() {
      return renderRequests;
    },
  };
}

export function emitTextDelta(session, message, delta) {
  if (message.content.at(-1)?.type !== "text") message.content.push({ type: "text", text: "" });
  const contentIndex = message.content.length - 1;
  const block = message.content[contentIndex];
  block.text += delta;
  session.emitEvent("message_update", {
    message,
    assistantMessageEvent: { type: "text_delta", contentIndex, partial: message, delta },
  }, session.ctx);
}

/**
 * Populate a multi-turn transcript + active chrome inside a live theme session.
 * Every tool call uses Pi's real ToolExecutionComponent and extension-registered renderers.
 */
export function populateRealisticSession(session, fixtures) {
  const { ctx, tui, sessionManager, emitEvent, resolveToolDefinition, markdownTransformers } = session;
  const mdTheme = getMarkdownTheme();
  const transcript = []; // { category, id, component }
  let callSeq = 0;
  let ts = BASE_EPOCH_MS + 1000;

  const nextId = (prefix) => `${prefix}-${++callSeq}`;
  const addTranscript = (category, id, component) => {
    transcript.push({ category, id, component });
    return component;
  };

  const makeTool = (toolName, toolCallId, args, result, opts = {}) => {
    const def = resolveToolDefinition(toolName);
    const comp = new ToolExecutionComponent(
      toolName,
      toolCallId,
      args,
      { showImages: false, outputPad: 1 },
      def,
      tui,
      ctx.cwd,
    );
    comp.setArgsComplete();
    comp.markExecutionStarted();
    if (opts.expanded) comp.setExpanded(true);
    if (result) {
      comp.updateResult(result, Boolean(opts.isPartial));
    }
    return comp;
  };

  const recordTurnTools = (toolCalls, results) => {
    const assistantMsg = {
      role: "assistant",
      content: toolCalls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.args })),
      api: ctx.model.api,
      provider: ctx.model.provider,
      model: ctx.model.id,
      usage: {
        input: 8000 + callSeq * 120,
        output: 420,
        cacheRead: 2400,
        cacheWrite: 150,
        totalTokens: 10970 + callSeq * 120,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: (ts += 500),
    };
    sessionManager.appendMessage(assistantMsg);
    emitEvent("message_start", { message: assistantMsg }, ctx);

    const comps = [];
    for (let i = 0; i < toolCalls.length; i++) {
      const c = toolCalls[i];
      const r = results[i];
      emitEvent("tool_execution_start", { type: "tool_execution_start", toolCallId: c.id, toolName: c.name, args: c.args }, ctx);
      const comp = makeTool(c.name, c.id, c.args, r.result, { expanded: r.expanded });
      emitEvent("tool_execution_end", {
        type: "tool_execution_end",
        toolCallId: c.id,
        toolName: c.name,
        result: r.result,
        isError: Boolean(r.result.isError),
      }, ctx);
      sessionManager.appendMessage({
        role: "toolResult",
        toolCallId: c.id,
        toolName: c.name,
        content: r.result.content,
        details: r.result.details,
        isError: Boolean(r.result.isError),
        timestamp: (ts += 200),
      });
      addTranscript(r.category ?? c.name, c.id, comp);
      comps.push(comp);
    }
    emitEvent("message_end", { message: assistantMsg }, ctx);
    return comps;
  };

  // 1. User + Assistant messages (6 + 6 = 12 items)
  for (let i = 0; i < 6; i++) {
    const prompt = fixtures.userPrompts[i];
    sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: prompt }], timestamp: (ts += 300) });
    const userComp = new UserMessageComponent(prompt, mdTheme, 1, markdownTransformers);
    addTranscript("message", `user-${i}`, userComp);

    const md = fixtures.assistantMarkdown(i);
    const asstMsg = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: md.thinking },
        { type: "text", text: md.text },
      ],
      api: ctx.model.api,
      provider: ctx.model.provider,
      model: ctx.model.id,
      usage: {
        input: 12000 + i * 1500,
        output: 650,
        cacheRead: 3500,
        cacheWrite: 200,
        totalTokens: 16350 + i * 1500,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: (ts += 400),
    };
    sessionManager.appendMessage(asstMsg);
    const asstComp = new AssistantMessageComponent(
      asstMsg,
      false,
      mdTheme,
      session.hiddenThinkingLabel,
      1,
      markdownTransformers,
    );
    addTranscript("message", `assistant-${i}`, asstComp);
  }

  // 2. Read tool calls (10 items: 4-file group + 3-file group + 3 single reads)
  recordTurnTools(
    [
      { id: nextId("read"), name: "read", args: { path: "shared/ui/native-tools.ts" } },
      { id: nextId("read"), name: "read", args: { path: "shared/ui/layout.ts", offset: 10, limit: 18 } },
      { id: nextId("read"), name: "read", args: { path: "shared/ui/render-cache.ts" } },
      { id: nextId("read"), name: "read", args: { path: "shared/ui/missing.ts" } },
    ],
    [
      { category: "read", expanded: true, result: { content: [{ type: "text", text: fixtures.readTsBody }], isError: false } },
      { category: "read", expanded: false, result: { content: [{ type: "text", text: `${fixtures.readSliceBody}\n\n[140 more lines in file. Use offset=28 to continue.]` }], isError: false } },
      { category: "read", expanded: false, result: { content: [{ type: "text", text: `${fixtures.readTruncatedBody}\n\n[Showing lines 1-50 of 260 (50.0KB limit). Use offset=51 to continue.]` }], details: { truncation: { truncated: true, content: fixtures.readTruncatedBody, outputLines: 50, firstLineExceedsLimit: false } }, isError: false } },
      { category: "read", expanded: false, result: { content: [{ type: "text", text: "ENOENT: no such file or directory, open 'shared/ui/missing.ts'" }], isError: true } },
    ],
  );
  recordTurnTools(
    [
      { id: nextId("read"), name: "read", args: { path: "scripts/working_journey.py" } },
      { id: nextId("read"), name: "read", args: { path: "package.json" } },
      { id: nextId("read"), name: "read", args: { path: "extensions/codex-ui/src/footer.ts" } },
    ],
    [
      { category: "read", expanded: true, result: { content: [{ type: "text", text: fixtures.readPyBody }], isError: false } },
      { category: "read", expanded: false, result: { content: [{ type: "text", text: JSON.stringify({ name: "pi-ext", version: "0.1.0", scripts: { check: "pnpm test" } }, null, 2) }], isError: false } },
      { category: "read", expanded: false, result: { content: [{ type: "text", text: fixtures.readTsBody }], isError: false } },
    ],
  );
  for (let i = 0; i < 3; i++) {
    recordTurnTools(
      [{ id: nextId("read"), name: "read", args: { path: `extensions/ui/src/view-${i}.ts` } }],
      [{ category: "read", expanded: i === 0, result: { content: [{ type: "text", text: fixtures.readTsBody }], isError: false } }],
    );
  }

  // 3. Edit tool calls (10 items: multi-hunk TS & Python syntax-highlighted diffs, collapsed + expanded)
  for (let i = 0; i < 10; i++) {
    const isPy = i % 2 === 1;
    const diff = isPy ? fixtures.pyEditDiff : fixtures.tsEditDiff;
    const filePath = isPy ? `scripts/harness_${i}.py` : `shared/ui/component_${i}.ts`;
    recordTurnTools(
      [{ id: nextId("edit"), name: "edit", args: { path: filePath, oldText: "old", newText: "new" } }],
      [{
        category: "edit",
        expanded: i % 3 === 0,
        result: {
          content: [{ type: "text", text: `Successfully replaced text in ${filePath}.` }],
          details: { diff: diff.diff, firstChangedLine: diff.firstChangedLine },
          isError: false,
        },
      }],
    );
  }

  // 4. Write tool calls (6 items: pure additions + multi-hunk overwrites)
  for (let i = 0; i < 6; i++) {
    const isAdded = i % 2 === 0;
    const filePath = isAdded ? `src/frame-telemetry-${i}.ts` : `src/render-pipeline-${i}.ts`;
    recordTurnTools(
      [{ id: nextId("write"), name: "write", args: { path: filePath, content: fixtures.newModuleContent } }],
      [{
        category: "write",
        expanded: i < 2,
        result: {
          content: [{ type: "text", text: `Successfully wrote ${fixtures.newModuleContent.length} bytes to ${filePath}` }],
          details: {
            codexWrite: {
              version: 1,
              action: isAdded ? "Added" : "Edited",
              patch: isAdded ? fixtures.newModulePatch : fixtures.tsWritePatch,
            },
          },
          isError: false,
        },
      }],
    );
  }

  // 5. Bash tool calls (14 items: 220+ ANSI line outputs, grouped bash, failing bash, collapsed + expanded)
  recordTurnTools(
    [
      { id: nextId("bash"), name: "bash", args: { command: "pnpm run test:codex-ui" } },
      { id: nextId("bash"), name: "bash", args: { command: "pnpm run test:claude-code-ui" } },
      { id: nextId("bash"), name: "bash", args: { command: "pnpm run test:antigravity-ui" } },
      { id: nextId("bash"), name: "bash", args: { command: "git status -sb && wc -l shared/ui/*.ts" } },
    ],
    [
      { category: "bash", expanded: true, result: { content: [{ type: "text", text: fixtures.bashAnsi220 }], isError: false, durationMs: 1420 } },
      { category: "bash", expanded: false, result: { content: [{ type: "text", text: fixtures.bashAnsi220 }], isError: false, durationMs: 980 } },
      { category: "bash", expanded: false, result: { content: [{ type: "text", text: fixtures.bashAnsi220 }], isError: false, durationMs: 840 } },
      { category: "bash", expanded: false, result: { content: [{ type: "text", text: "## perf/themes-extreme\n 420 shared/ui/native-tools.ts\n 310 shared/ui/layout.ts" }], isError: false, durationMs: 110 } },
    ],
  );
  for (let i = 0; i < 10; i++) {
    const isErr = i === 3 || i === 8;
    recordTurnTools(
      [{ id: nextId("bash"), name: "bash", args: { command: isErr ? `pnpm test --run suite-${i}` : `pnpm exec vitest run batch-${i}` } }],
      [{
        category: "bash",
        expanded: i === 0 || i === 3,
        result: {
          content: [{ type: "text", text: isErr ? fixtures.bashErrorAnsi : fixtures.bashAnsi220 }],
          isError: isErr,
          durationMs: 650 + i * 95,
        },
      }],
    );
  }

  // 6. Discovery tools: grep / find / ls (12 items)
  for (let i = 0; i < 4; i++) {
    recordTurnTools(
      [
        { id: nextId("grep"), name: "grep", args: { pattern: "fitToWidth", path: "shared/ui" } },
        { id: nextId("find"), name: "find", args: { pattern: "*.ts", path: "extensions" } },
        { id: nextId("ls"), name: "ls", args: { path: "shared/ui" } },
      ],
      [
        { category: "discovery", expanded: i === 0, result: { content: [{ type: "text", text: fixtures.grepLines }], isError: false } },
        { category: "discovery", expanded: i === 1, result: { content: [{ type: "text", text: fixtures.findLines }], isError: false } },
        { category: "discovery", expanded: i === 2, result: { content: [{ type: "text", text: fixtures.lsLines }], isError: false } },
      ],
    );
  }

  // 7. Remote / MCP tools (12 items)
  const remoteSpecs = [
    { name: "mcp__github__search_issues", args: { query: "render cache invalidation" }, text: fixtures.mcpSearchJson, isError: false, expanded: true },
    { name: "mcp__docs__query", args: { q: "pi-tui incremental render" }, text: fixtures.mcpDocsJson, isError: false, expanded: false },
    { name: "tool_search", args: { query: "workspace telemetry" }, text: fixtures.toolSearchText, isError: false, expanded: false },
    { name: "list_mcp_resources", args: { server: "docs" }, text: fixtures.mcpResourcesText, isError: false, expanded: true },
    { name: "mcp__metrics__snapshot", args: { window: "15m" }, text: "Request timed out after 10000ms while waiting for metrics backend", isError: true, expanded: false },
    { name: "mcp__github__search_issues", args: { query: "diff folding visual wrap" }, text: fixtures.mcpSearchJson, isError: false, expanded: false },
  ];
  for (let round = 0; round < 2; round++) {
    for (const r of remoteSpecs) {
      recordTurnTools(
        [{ id: nextId("mcp"), name: r.name, args: r.args }],
        [{ category: "remote", expanded: round === 0 && r.expanded, result: { content: [{ type: "text", text: r.text }], isError: r.isError, durationMs: 310 } }],
      );
    }
  }

  // 8. Codemode tool calls with nested child tool calls (8 items)
  for (let i = 0; i < 8; i++) {
    const parentId = nextId("codemode");
    const code = `const matches = await tools.grep({ pattern: "fitToWidth" });\nconst file = await tools.read({ path: "shared/ui/layout.ts" });\nreturn { count: ${i + 1}, ok: true };`;
    const parentMsg = {
      role: "assistant",
      content: [{ type: "toolCall", id: parentId, name: "codemode", arguments: { code } }],
      api: ctx.model.api,
      provider: ctx.model.provider,
      model: ctx.model.id,
      stopReason: "toolUse",
      timestamp: (ts += 300),
    };
    sessionManager.appendMessage(parentMsg);
    emitEvent("message_start", { message: parentMsg }, ctx);
    emitEvent("tool_execution_start", { type: "tool_execution_start", toolCallId: parentId, toolName: "codemode", args: { code } }, ctx);

    const children = [
      { toolName: "grep", args: { pattern: "fitToWidth", path: "shared/ui" }, text: fixtures.grepLines },
      { toolName: "read", args: { path: "shared/ui/layout.ts" }, text: fixtures.readTsBody },
      { toolName: "bash", args: { command: "pnpm run typecheck" }, text: fixtures.bashAnsiLines.slice(0, 40).join("\n") },
      { toolName: "mcp__docs__query", args: { q: `codemode-check-${i}` }, text: fixtures.mcpDocsJson },
      { toolName: "find", args: { pattern: "*.ts", path: "shared/ui" }, text: fixtures.findLines },
      { toolName: "ls", args: { path: "extensions" }, text: fixtures.lsLines },
    ];
    children.forEach((child, cIdx) => {
      const childId = `${parentId}/${cIdx}`;
      emitEvent("tool_execution_start", {
        type: "tool_execution_start",
        toolCallId: childId,
        parentToolCallId: parentId,
        toolName: child.toolName,
        args: child.args,
      }, ctx);
      emitEvent("tool_execution_end", {
        type: "tool_execution_end",
        toolCallId: childId,
        parentToolCallId: parentId,
        toolName: child.toolName,
        result: { content: [{ type: "text", text: child.text }], isError: false },
        isError: false,
      }, ctx);
    });

    const parentResult = {
      content: [{ type: "text", text: JSON.stringify({ count: i + 1, ok: true, children: children.length }) }],
      isError: false,
      durationMs: 480 + i * 25,
    };
    emitEvent("tool_execution_end", {
      type: "tool_execution_end",
      toolCallId: parentId,
      toolName: "codemode",
      result: parentResult,
      isError: false,
    }, ctx);
    const comp = makeTool("codemode", parentId, { code }, parentResult, { expanded: i < 2 });
    sessionManager.appendMessage({
      role: "toolResult",
      toolCallId: parentId,
      toolName: "codemode",
      content: parentResult.content,
      isError: false,
      timestamp: (ts += 200),
    });
    emitEvent("message_end", { message: parentMsg }, ctx);
    addTranscript("codemode", parentId, comp);
  }

  // Activate working indicator & editor draft with $skill mentions
  emitEvent("agent_start", {}, ctx);
  const liveMsg = {
    role: "assistant",
    content: [],
    api: ctx.model.api,
    provider: ctx.model.provider,
    model: ctx.model.id,
    stopReason: "stop",
    timestamp: (ts += 100),
  };
  emitEvent("message_start", { message: liveMsg }, ctx);
  emitTextDelta(session, liveMsg, "Analyzing frame render pipeline and syntax caches...");

  session.editor.setText(
    "Run $verify-pi-codex-ui and $refactor on shared/ui/native-tools.ts, then $review all diff caches.",
  );

  return {
    transcript,
    liveMsg,
    renderChrome(width) {
      const header = session.header ? session.header.render(width) : [];
      const working = session.working ? session.working.render(width) : [];
      const editor = session.editor ? session.editor.render(width) : [];
      const footer = session.footer ? session.footer.render(width) : [];
      return { header, working, editor, footer };
    },
    invalidateAll() {
      session.header?.invalidate?.();
      session.working?.invalidate?.();
      session.editor?.invalidate?.();
      session.footer?.invalidate?.();
      for (const item of transcript) {
        item.component.invalidate?.();
      }
    },
  };
}
