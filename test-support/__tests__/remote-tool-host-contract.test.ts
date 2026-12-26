import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import {
  createMcpExtension,
  type ExtensionAPI,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { createToolHtmlRenderer } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/export-html/tool-renderer.js";
import { ToolExecutionComponent } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/tool-execution.js";
import {
  initTheme,
  loadThemeFromPath,
  setThemeInstance,
  theme as hostTheme,
} from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import codexUiExtension from "../../extensions/codex-ui/src/index.js";
import { codexToolPresentation, createCodexNestedExtraRenderers } from "../../extensions/codex-ui/src/remote-tools.js";
import { codexTools } from "../../extensions/codex-ui/src/tools.js";
import claudeUiExtension from "../../extensions/claude-code-ui/src/index.js";
import { claudeToolPresentation, createClaudeNestedExtraRenderers } from "../../extensions/claude-code-ui/src/remote-tools.js";
import { claudeTools } from "../../extensions/claude-code-ui/src/tools.js";
import antigravityUiExtension from "../../extensions/antigravity-ui/src/index.js";
import { antigravityToolPresentation } from "../../extensions/antigravity-ui/src/remote-tools.js";
import { createAntigravityNestedExtraRenderers } from "../../extensions/antigravity-ui/src/discovery-tools.js";
import { antigravityTools } from "../../extensions/antigravity-ui/src/tools.js";
import { CodemodeStore } from "../../shared/ui/codemode-model.js";
import { CodemodePresentation } from "../../shared/ui/codemode-presentation.js";
import { hostKeybindingHints } from "../../shared/ui/keybinding-hints.js";
import { prepareRemotePreview } from "../../shared/ui/mcp-tool-preview.js";
import { registerRemoteToolRenderers, renderRemotePreviewBody } from "../../shared/ui/mcp-tool-renderers.js";
import { ToolRenderCache } from "../../shared/ui/render-cache.js";
import { withEnv } from "../env.js";

function collectResolvers(install: (pi: ExtensionAPI) => void) {
  const resolvers: Array<(toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined> = [];
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, any>();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool() {},
    registerCommand(name: string, config: any) {
      commands.set(name, config);
    },
    registerShortcut() {},
    registerFlag() {},
    registerMarkdownTransformer() {},
    registerToolRenderer(resolver: (toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined) {
      resolvers.push(resolver);
    },
    getThinkingLevel: () => "off",
    getMcpServers: () => [],
    events: { on() {}, emit() {} },
  };
  install(pi as unknown as ExtensionAPI);
  return { resolvers, handlers, commands };
}

function runResolverChain(
  resolvers: Array<(toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined>,
  toolName: string,
  base: () => ToolRenderers | undefined,
): ToolRenderers | undefined {
  const step = (index: number): ToolRenderers | undefined =>
    index < resolvers.length ? resolvers[index]!(toolName, () => step(index + 1)) : base();
  return step(0);
}

test.each([
  ["codex-ui", codexUiExtension],
  ["claude-code-ui", claudeUiExtension],
  ["antigravity-ui", antigravityUiExtension],
] as const)("%s overrides builtin:mcp regardless of extension load order and passes unknown tools through", (_name, ext) => {
  const mcp = collectResolvers(createMcpExtension());
  const ui = collectResolvers((pi) => ext(pi));
  const baseDefault: ToolRenderers = { renderCall: () => ({ render: () => ["BASE"], invalidate() {} }) };

  for (const chain of [
    [...mcp.resolvers, ...ui.resolvers],
    [...ui.resolvers, ...mcp.resolvers],
  ]) {
    for (const target of [
      "mcp__context7__query-docs",
      "list_mcp_resources",
      "list_mcp_resource_templates",
      "read_mcp_resource",
      "tool_search",
      "codemode",
    ]) {
      const resolved = runResolverChain(chain, target, () => baseDefault);
      assert.equal(resolved?.renderShell, "self", `expected self shell for ${target}`);
    }
    const unknown = runResolverChain(chain, "third_party_chart", () => baseDefault);
    assert.equal(unknown, baseDefault);
  }
});

test.each([
  ["codex-ui", codexUiExtension, "extensions/codex-ui/themes/codex-pi.json"],
  ["claude-code-ui", claudeUiExtension, "extensions/claude-code-ui/themes/claude-code.json"],
  ["antigravity-ui", antigravityUiExtension, "extensions/antigravity-ui/themes/antigravity-pi.json"],
] as const)("%s renders valid dual-slot HTML export for direct MCP and codemode without cross-branch leakage", (_name, ext, themeFile) => {
  setThemeInstance(loadThemeFromPath(themeFile, "truecolor"));
  try {
    const ui = collectResolvers((pi) => ext(pi));
    const html = createToolHtmlRenderer({
      getToolRenderers: (toolName: string) => runResolverChain(ui.resolvers, toolName, () => undefined),
      theme: hostTheme,
      cwd: "/repo",
      width: 100,
    });

    // Direct MCP HTML export: cold failed call never freezes "Calling"/"Running" in header.
    const mcpCallHtml = html.renderCall("m1", "mcp__demo__search", { query: "vitest", api_key: "secret-123" });
    assert.ok(mcpCallHtml && mcpCallHtml.includes("demo/search"));
    assert.ok(!mcpCallHtml.includes("secret-123"));
    assert.doesNotMatch(mcpCallHtml, /\bCalling\b|\bRunning\b/);
    const mcpResHtml = html.renderResult(
      "m1",
      "mcp__demo__search",
      [{ type: "text", text: JSON.stringify({ items: [1, 2, 3] }) }],
      { server: "demo", tool: "search" },
      false,
    );
    assert.ok(mcpResHtml?.expanded?.includes("items"));

    const failedCallHtml = html.renderCall("m-fail", "mcp__demo__echo", {});
    assert.ok(failedCallHtml && failedCallHtml.includes("demo/echo"));
    assert.doesNotMatch(failedCallHtml, /\bCalling\b|\bRunning\b/);
    const failedResHtml = html.renderResult(
      "m-fail",
      "mcp__demo__echo",
      [{ type: "text", text: "permission denied" }],
      { server: "demo", tool: "echo" },
      true,
    );
    assert.ok(failedResHtml?.expanded?.includes("Failed"));
    assert.ok(failedResHtml?.expanded?.includes("permission denied"));

    // Oversized (>24 KiB) truncated JSON never leaks `"token"` or `"credentials":[...]` in exported HTML.
    html.renderCall("m-big", "mcp__demo__big", {});
    const bigResHtml = html.renderResult(
      "m-big",
      "mcp__demo__big",
      [{ type: "text", text: JSON.stringify({ token: "SYNTHETIC-ONLY", credentials: ["DEMO-LIST"], big: "A".repeat(26_000) }) }],
      { server: "demo", tool: "big" },
      false,
    );
    assert.ok(!bigResHtml?.collapsed?.includes("SYNTHETIC-ONLY"));
    assert.ok(!bigResHtml?.expanded?.includes("SYNTHETIC-ONLY"));
    assert.ok(!bigResHtml?.collapsed?.includes("DEMO-LIST"));
    assert.ok(!bigResHtml?.expanded?.includes("DEMO-LIST"));

    // `Error: token=DEMO-TEXT` redacts `DEMO-TEXT` in both collapsed and expanded export.
    html.renderCall("m-err-tok", "mcp__demo__echo", {});
    const errTokHtml = html.renderResult(
      "m-err-tok",
      "mcp__demo__echo",
      [{ type: "text", text: "Error: token=DEMO-TEXT" }],
      { server: "demo", tool: "echo" },
      true,
    );
    assert.ok(!errTokHtml?.collapsed?.includes("DEMO-TEXT"));
    assert.ok(!errTokHtml?.expanded?.includes("DEMO-TEXT"));

    // Deeply nested JSON beyond depth limit emits explicit truncation notice for both ok and error results.
    let deepObj: Record<string, unknown> = { leaf: "DEEP-LEAF" };
    for (let i = 0; i < 16; i++) deepObj = { child: deepObj };
    html.renderCall("m-deep", "mcp__demo__deep", {});
    const deepResHtml = html.renderResult(
      "m-deep",
      "mcp__demo__deep",
      [{ type: "text", text: JSON.stringify(deepObj) }],
      { server: "demo", tool: "deep" },
      false,
    );
    assert.ok(deepResHtml?.expanded?.includes("[truncated]"));
    assert.ok(deepResHtml?.expanded?.includes("Preview truncated"));

    html.renderCall("m-deep-err", "mcp__demo__deep", {});
    const deepErrHtml = html.renderResult(
      "m-deep-err",
      "mcp__demo__deep",
      [{ type: "text", text: JSON.stringify(deepObj) }],
      { server: "demo", tool: "deep" },
      true,
    );
    assert.ok((deepErrHtml?.collapsed ?? deepErrHtml?.expanded)?.includes("Preview truncated"));
    assert.ok(deepErrHtml?.expanded?.includes("Preview truncated"));

    // Oversized multi-line error (> 24 KiB & > 500 visual lines): expanded footer states display limit.
    const longErrText = Array.from({ length: 1200 }, (_, i) => `err-line-${i}-${"x".repeat(20)}`).join("\n");
    html.renderCall("m-long-err", "mcp__demo__longerr", {});
    const longErrHtml = html.renderResult(
      "m-long-err",
      "mcp__demo__longerr",
      [{ type: "text", text: longErrText }],
      { server: "demo", tool: "longerr" },
      true,
    );
    assert.ok(longErrHtml?.expanded?.includes("UI display limit"));

    // Host save-failure notice on error with brackets in path preserves full reason and never says `full text in session`.
    const enospcErr = `Warning: truncated output (original token count: 9000)\nTotal output lines: 900\n\n${"E".repeat(26_000)}\n\n[Could not save the full output: ENOSPC: no space left on device, open '/tmp/[demo]/result.txt']`;
    html.renderCall("m-enospc", "mcp__demo__enospc", {});
    const enospcHtml = html.renderResult(
      "m-enospc",
      "mcp__demo__enospc",
      [{ type: "text", text: enospcErr }],
      { server: "demo", tool: "enospc" },
      true,
    );
    assert.ok(enospcHtml?.expanded?.includes("/tmp/[demo]/result.txt"));
    assert.ok(!enospcHtml?.expanded?.includes("full text in session"));

    // Same-width TUI render followed by >512 evictions from settledCalls still prefixes status on HTML export.
    const tuiCtxForS9 = { mode: "tui" };
    const remoteRenderer = runResolverChain(ui.resolvers, "mcp__demo__echo", () => undefined)!;
    const tuiState = {};
    const tuiRenderCtx: any = {
      ...hostKeybindingHints({}),
      toolCallId: "m-evict-0",
      args: {},
      state: tuiState,
      cwd: "/repo",
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      showImages: false,
      isError: true,
      outputPad: 1,
      invalidate() {},
    };
    remoteRenderer.renderCall!({}, hostTheme, tuiRenderCtx).render(100);
    remoteRenderer.renderResult!(
      { content: [{ type: "text", text: "permission denied" }], details: { server: "demo", tool: "echo" } },
      { expanded: false, isPartial: false },
      hostTheme,
      tuiRenderCtx,
    ).render(100);
    for (let k = 0; k < 515; k++) {
      for (const h of ui.handlers.get("tool_execution_end") ?? []) {
        h({ type: "tool_execution_end", toolName: "mcp__demo__echo", toolCallId: `m-fill-${k}`, isError: false, result: { content: [] } }, tuiCtxForS9);
      }
    }
    html.renderCall("m-evict-0", "mcp__demo__echo", {});
    const evictedResHtml = html.renderResult(
      "m-evict-0",
      "mcp__demo__echo",
      [{ type: "text", text: "permission denied" }],
      { server: "demo", tool: "echo" },
      true,
    );
    assert.ok((evictedResHtml?.collapsed ?? evictedResHtml?.expanded)?.includes("Failed"));

    // read_mcp_resource heading redacts sensitive query tokens in HTTPS, custom URI schemes, and client_secret.
    const resourceCallHtml = html.renderCall("r1", "read_mcp_resource", {
      server: "docs",
      uri: "https://docs.example/a?access_token=demo-value&v=1",
    });
    assert.ok(resourceCallHtml && !resourceCallHtml.includes("demo-value"));
    assert.ok(resourceCallHtml.includes("docs.example/a"));

    const customUriCallHtml = html.renderCall("r2", "read_mcp_resource", {
      server: "docs",
      uri: "docs://reference/item?client_secret=DEMO-URI",
    });
    assert.ok(customUriCallHtml && !customUriCallHtml.includes("DEMO-URI"));
    assert.ok(customUriCallHtml.includes("docs://reference/item"));

    // Codemode failure summary redacts child error text in both collapsed and expanded export.
    html.renderCall("cm-secret", "codemode", { code: "call()" });
    const cmSecretHtml = html.renderResult(
      "cm-secret",
      "codemode",
      [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\nOK" }],
      {
        calls: [
          { id: "cm-secret/1", name: "mcp__demo__echo", args: "{}", status: "error", error: "token=DEMO-CHILD" },
        ],
      },
      false,
    );
    assert.ok(!cmSecretHtml?.collapsed?.includes("DEMO-CHILD"));
    assert.ok(!cmSecretHtml?.expanded?.includes("DEMO-CHILD"));

    // Codemode HTML export call slot has standalone title only (no Preparing / 0 calls / (No output)),
    // result slot carries final status + calls + output, and exporting never pollutes /inspect store.
    const cmCallHtml = html.renderCall("cm-export", "codemode", { code: "text('hello')" });
    assert.ok(cmCallHtml && cmCallHtml.length > 0);
    assert.doesNotMatch(cmCallHtml, /Preparing|0 calls|\(No output\)/);
    const cmResHtml = html.renderResult(
      "cm-export",
      "codemode",
      [{ type: "text", text: "Script completed\nWall time 0.2 seconds\nOutput:\nEXPORTED-PAYLOAD" }],
      {
        calls: [
          { id: "cm-export/1", name: "mcp__demo__search", args: "{\"query\":\"hi\"}", status: "ok", durationMs: 120 },
        ],
      },
      false,
    );
    assert.ok(cmResHtml?.expanded);
    assert.match(cmResHtml.expanded, /Script completed/);
    assert.match(cmResHtml.expanded, /EXPORTED-PAYLOAD/);
    assert.match(cmResHtml.expanded, /demo\/search/);

    // Verify cold export did not insert into live branch CodemodeStore used by /inspect
    const notifications: string[] = [];
    const inspectCmd = ui.commands.get("inspect");
    assert.ok(inspectCmd);
    inspectCmd.handler("", { mode: "tui", ui: { notify: (msg: string) => notifications.push(msg) } });
    assert.ok(notifications.some((m) => m.includes("No codemode execution on this branch")));

    // Active-branch HTML export: a settled live-branch codemode row emits header in renderCall.
    // and body in renderResult so payload and summary appear strictly once.
    const tuiCtx = { mode: "tui" };
    for (const h of ui.handlers.get("tool_execution_start") ?? []) {
      h({ type: "tool_execution_start", toolName: "codemode", toolCallId: "cm-live", args: { code: "fail()" } }, tuiCtx);
    }
    for (const h of ui.handlers.get("tool_execution_end") ?? []) {
      h({
        type: "tool_execution_end",
        toolName: "codemode",
        toolCallId: "cm-live",
        isError: true,
        result: {
          content: [{ type: "text", text: "Script failed\nWall time 0.1 seconds\nOutput:\nROUND2-PAYLOAD\n\nScript error:\nboom" }],
          details: {
            calls: [
              { id: "cm-live/1", name: "mcp__demo__fail", args: "{}", status: "error", error: "boom" },
            ],
          },
        },
      }, tuiCtx);
    }
    const liveCallHtml = html.renderCall("cm-live", "codemode", { code: "fail()" }) ?? "";
    const liveResHtml = html.renderResult(
      "cm-live",
      "codemode",
      [{ type: "text", text: "Script failed\nWall time 0.1 seconds\nOutput:\nROUND2-PAYLOAD\n\nScript error:\nboom" }],
      { calls: [{ id: "cm-live/1", name: "mcp__demo__fail", args: "{}", status: "error", error: "boom" }] },
      true,
    );
    const liveCombined = `${liveCallHtml}\n${liveResHtml?.expanded ?? ""}`;
    assert.equal(liveCallHtml.includes("ROUND2-PAYLOAD"), false);
    assert.equal(liveCallHtml.includes("1 call"), false);
    assert.equal(liveCombined.split("ROUND2-PAYLOAD").length - 1, 1);
    assert.equal(liveCombined.split("1 call").length - 1, 1);
  } finally {
    initTheme("dark", false);
  }
});

test.each([
  ["codex-ui", codexUiExtension, "extensions/codex-ui/themes/codex-pi.json"],
  ["claude-code-ui", claudeUiExtension, "extensions/claude-code-ui/themes/claude-code.json"],
  ["antigravity-ui", antigravityUiExtension, "extensions/antigravity-ui/themes/antigravity-pi.json"],
] as const)("%s MouseRegion click-to-expand respects 4 hit zones on self-rendered MCP cards", (_name, ext, themeFile) => {
  setThemeInstance(loadThemeFromPath(themeFile, "truecolor"));
  try {
    const ui = collectResolvers((pi) => ext(pi));
    const renderer = runResolverChain(ui.resolvers, "mcp__demo__echo", () => undefined)!;
    const mouse = (x: number, y: number, height: number) => ({
      type: "click" as const,
      button: "left" as const,
      x,
      y,
      screenX: x,
      screenY: y,
      width: 80,
      height,
      shift: false,
      alt: false,
      ctrl: false,
    });
    const comp = new ToolExecutionComponent(
      "mcp__demo__echo",
      "click-1",
      { text: "hello" },
      { showImages: false, outputPad: 1 },
      renderer,
      { requestRender() {} } as any,
      "/repo",
    );
    comp.render(80);
    // Zone 1: before any result arrives, clicking returns undefined
    assert.equal(comp.handleMouse(mouse(5, 1, 10)), undefined);

    // Partial result enables click-to-expand
    comp.updateResult(
      { content: [{ type: "text", text: "Progress 1/3" }], details: { server: "demo", tool: "echo" }, isError: false },
      true,
    );
    const rendered = comp.render(80);
    // Zone 2: y=0 is self top spacer -> miss
    assert.equal(comp.handleMouse(mouse(5, 0, rendered.length)), undefined);
    // Zone 3: y=1 is call header -> toggles expanded once
    const hit = comp.handleMouse(mouse(5, 1, rendered.length));
    assert.equal(hit?.handled, true);
    // Final result shows expanded Arguments section because click toggled expanded=true
    comp.updateResult(
      { content: [{ type: "text", text: "{\"ok\":true}" }], details: { server: "demo", tool: "echo" }, isError: false },
      false,
    );
    const expandedRendered = comp.render(80);
    assert.match(expandedRendered.join("\n"), /Arguments/);
    // Zone 4: below selfRenderHeight (image region) -> miss
    assert.equal(comp.handleMouse(mouse(5, expandedRendered.length + 1, expandedRendered.length + 4)), undefined);
  } finally {
    initTheme("dark", false);
  }
});

test.each([
  ["codex-ui", codexToolPresentation, "extensions/codex-ui/themes/codex-pi.json"],
  ["claude-code-ui", claudeToolPresentation, "extensions/claude-code-ui/themes/claude-code.json"],
  ["antigravity-ui", antigravityToolPresentation, "extensions/antigravity-ui/themes/antigravity-pi.json"],
] as const)("%s direct MCP respects width matrix, outputPad, NO_COLOR, and 500-line unspilled expanded arrays", (_name, skin, themeFile) => {
  const t = loadThemeFromPath(themeFile, "truecolor");
  const cache = new ToolRenderCache();
  let resolver!: (toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined;
  registerRemoteToolRenderers(
    { registerToolRenderer: (fn: typeof resolver) => { resolver = fn; } } as unknown as ExtensionAPI,
    skin,
    { renderCache: cache },
  );
  const renderer = resolver("mcp__demo__items", () => undefined)!;

  // Sub-20KiB 450-line JSON array without fullOutputPath must NOT silently cap at 80 lines.
  const arrayPayload = JSON.stringify(Array.from({ length: 450 }, (_, i) => i), null, 2);
  const state = {};
  const ctx: any = {
    ...hostKeybindingHints({}),
    toolCallId: "arr-1",
    args: { page: 1 },
    state,
    lastComponent: undefined,
    cwd: "/repo",
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded: true,
    showImages: false,
    isError: false,
    durationMs: 42,
    outputPad: 1,
    invalidate() {},
  };
  const resComp = renderer.renderResult!(
    { content: [{ type: "text", text: arrayPayload }], details: { server: "demo", tool: "items" } },
    { expanded: true, isPartial: false },
    t,
    ctx,
  );
  const expandedText = resComp.render(100).join("\n");
  assert.match(expandedText, /449/);

  // Width & padding matrix
  for (const width of [0, 1, 2, 8, 16, 24, 35, 36, 80, 120]) {
    for (const pad of [0, 1, 3]) {
      const cState = {};
      const cCtx = { ...ctx, state: cState, outputPad: pad, expanded: false };
      const callLines = renderer.renderCall!({ query: "hello" }, t, cCtx).render(width);
      const resLines = renderer.renderResult!(
        { content: [{ type: "text", text: "line 1\nline 2\nline 3\nline 4\nline 5\nline 6" }], details: { server: "demo", tool: "items" } },
        { expanded: false, isPartial: false },
        t,
        cCtx,
      ).render(width);
      for (const line of [...callLines, ...resLines]) {
        assert.ok(visibleWidth(line) <= width, `overflow at width=${width}, pad=${pad}: ${line}`);
      }
    }
  }

  // NO_COLOR produces zero ANSI SGR sequences while keeping readable status text
  withEnv({ NO_COLOR: "1" }, () => {
    const ncState = {};
    const ncCtx = { ...ctx, state: ncState, isError: true, expanded: false };
    const callComp = renderer.renderCall!({ query: "fail" }, t, ncCtx);
    const resComp = renderer.renderResult!(
      { content: [{ type: "text", text: "MCP request timed out after 500ms" }], details: undefined },
      { expanded: false, isPartial: false },
      t,
      ncCtx,
    );
    const all = [...callComp.render(80), ...resComp.render(80)].join("\n");
    assert.ok(!all.includes("\x1b["), "NO_COLOR output must contain no ANSI escapes");
    assert.match(all, /Timed out/);
  });
});

test.each([
  ["codex-ui", codexToolPresentation, codexTools, createCodexNestedExtraRenderers(), "extensions/codex-ui/themes/codex-pi.json"],
  ["claude-code-ui", claudeToolPresentation, claudeTools, createClaudeNestedExtraRenderers(), "extensions/claude-code-ui/themes/claude-code.json"],
  ["antigravity-ui", antigravityToolPresentation, antigravityTools, createAntigravityNestedExtraRenderers(), "extensions/antigravity-ui/themes/antigravity-pi.json"],
] as const)("%s codemode renders nested grep, MCP, models.* cost, and follows single-token theme changes", (_name, skin, layout, extras, themeFile) => {
  const dir = mkdtempSync(join(tmpdir(), "remote-theme-"));
  const file = join(dir, "theme.json");
  const palette = JSON.parse(readFileSync(themeFile, "utf8"));
  function recolor(token: string, hex: string): Theme {
    const next = structuredClone(palette);
    next.colors[token] = hex;
    writeFileSync(file, JSON.stringify(next));
    return loadThemeFromPath(file, "truecolor");
  }

  try {
    const store = new CodemodeStore();
    store.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "p", args: { code: "const x = 1;" } });
    store.event({ type: "tool_execution_start", toolName: "grep", toolCallId: "p/1", parentToolCallId: "p", args: { pattern: "foo", path: "a.ts" } });
    store.event({ type: "tool_execution_end", toolName: "grep", toolCallId: "p/1", parentToolCallId: "p", isError: false, result: { content: [{ type: "text", text: "a.ts:1:foo" }] } });
    store.event({ type: "tool_execution_start", toolName: "mcp__demo__echo", toolCallId: "p/2", parentToolCallId: "p", args: { msg: "hi" } });
    store.event({ type: "tool_execution_end", toolName: "mcp__demo__echo", toolCallId: "p/2", parentToolCallId: "p", isError: false, result: { content: [{ type: "text", text: "{\"ok\":true}" }], details: { server: "demo", tool: "echo" } } });
    store.event({
      type: "tool_execution_end",
      toolName: "codemode",
      toolCallId: "p",
      isError: false,
      result: {
        content: [{ type: "text", text: "Script completed\nWall time 0.3 seconds\nOutput:\nDONE" }],
        details: {
          calls: [
            { id: "p/3", name: "models.classify", args: "{}", status: "ok", durationMs: 180, cost: 0.0018 },
          ],
        },
      },
    });
    const row = store.get("p")!;
    const mounted = new CodemodePresentation(store, new Map(), layout, skin, extras);
    const t1 = recolor("accent", "#ff0000");
    const first = mounted.tree(row, t1, 100, true, dir, "ctrl+o");
    const text = first.join("\n");
    assert.match(text, /demo\/echo/);
    assert.match(text, /\$0\.0018/);
    assert.match(text, /a\.ts:1:foo/);

    // Single-token replacement: mounted view must equal freshly constructed view
    for (const token of ["accent", "toolOutput", "borderMuted", "syntaxKeyword"]) {
      const t2 = recolor(token, "#00ff00");
      const mountedTree = mounted.tree(row, t2, 100, true, dir, "ctrl+o");
      const freshTree = new CodemodePresentation(store, new Map(), layout, skin, extras).tree(row, t2, 100, true, dir, "ctrl+o");
      assert.deepEqual(mountedTree, freshTree, `tree cache drift on token=${token}`);

      const mountedScript = mounted.detail(row, { tab: "Script", selected: 0, scroll: 0 }, t2, 100, dir);
      const freshScript = new CodemodePresentation(store, new Map(), layout, skin, extras).detail(row, { tab: "Script", selected: 0, scroll: 0 }, t2, 100, dir);
      assert.deepEqual(mountedScript, freshScript, `script detail cache drift on token=${token}`);
    }

    // Restored metadata-only powershell/grep (no ResultCapture) reports raw result unavailable, not (no output).
    const restoredStore = new CodemodeStore();
    restoredStore.rebuild([
      { role: "assistant", content: [{ type: "toolCall", id: "r", name: "codemode", arguments: { code: "" } }] },
      {
        role: "toolResult",
        toolCallId: "r",
        toolName: "codemode",
        isError: false,
        content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n1" }],
        nestedCalls: {
          calls: [
            { id: "r/1", name: "powershell", arguments: { command: "Write-Output 1" }, status: "ok", durationMs: 15 },
            { id: "r/2", name: "mcp__demo__slow", arguments: {}, status: "error", error: "MCP request timed out after 500ms" },
          ],
        },
      },
    ]);
    const restoredView = new CodemodePresentation(restoredStore, new Map(), layout, skin, extras);
    const restoredCollapsed = restoredView.tree(restoredStore.get("r")!, t1, 100, false, dir, "ctrl+o").join("\n");
    const restoredExpanded = restoredView.tree(restoredStore.get("r")!, t1, 100, true, dir, "ctrl+o").join("\n");
    assert.match(restoredExpanded, /Raw result unavailable/);
    assert.doesNotMatch(restoredExpanded, /\(no output\)/);
    // Nested MCP timeout error classifies as Timed out in both collapsed and expanded views.
    assert.match(restoredCollapsed, /demo\/slow\(\).*Timed out/);
    assert.doesNotMatch(restoredCollapsed, /demo\/slow\(\).*Failed/);
    assert.match(restoredExpanded, /Timed out/);

    // `/inspect -> Calls` argument block redacts URI query secrets consistently with the nested card.
    const secretCallStore = new CodemodeStore();
    secretCallStore.rebuild([
      { role: "assistant", content: [{ type: "toolCall", id: "s14", name: "codemode", arguments: { code: "" } }] },
      {
        role: "toolResult",
        toolCallId: "s14",
        toolName: "codemode",
        isError: false,
        content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\ntoken=DEMO-OUT" }],
        nestedCalls: {
          calls: [
            {
              id: "s14/1",
              name: "read_mcp_resource",
              arguments: { server: "docs", uri: "docs://example.local/data?client_secret=DEMO-URI" },
              status: "ok",
            },
          ],
        },
      },
    ]);
    const secretPres = new CodemodePresentation(secretCallStore, new Map(), layout, skin, extras);
    const inspectDetail = secretPres.detail(secretCallStore.get("s14")!, { tab: "Calls", selected: 0, scroll: 0 }, t1, 100, dir).join("\n");
    assert.ok(!inspectDetail.includes("DEMO-URI"));
    assert.ok(inspectDetail.includes("docs://example.local/data"));
    // Unskinned fallback: `Output to model` also redacts secrets when no skin is supplied.
    const unskinnedTree = new CodemodePresentation(secretCallStore, new Map(), layout).tree(secretCallStore.get("s14")!, t1, 100, false, dir, "ctrl+o").join("\n");
    assert.ok(!unskinnedTree.includes("DEMO-OUT"));

    // Single nested bash with wrapped capture-save error must not clip its trailing path at 8 lines.
    const captureStore = new CodemodeStore();
    const longPath = "/tmp/very-long-nested-capture-directory-name/nested-subpath/pi-bash-capture-save-failure.log";
    captureStore.event({ type: "tool_execution_start", toolName: "codemode", toolCallId: "cap", args: { code: "await tools.bash({command:'cat capture.txt'})" } });
    captureStore.event({ type: "tool_execution_start", toolName: "bash", toolCallId: "cap/1", parentToolCallId: "cap", args: { command: "cat capture.txt" } });
    captureStore.event({
      type: "tool_execution_end",
      toolName: "bash",
      toolCallId: "cap/1",
      parentToolCallId: "cap",
      isError: false,
      result: {
        content: [{
          type: "text",
          text: `tail-1\ntail-2\ntail-3\ntail-4\ntail-5\nCAPTURE-END\n\n[Showing lines 2-7 of 7. Could not save the full output: ENOTDIR: not a directory, open '${longPath}']`,
        }],
        details: {
          truncation: { truncated: true, outputLines: 6, totalLines: 7, truncatedBy: "bytes" },
          fullOutputError: `ENOTDIR: not a directory, open '${longPath}'`,
        },
      },
    });
    captureStore.event({
      type: "tool_execution_end",
      toolName: "codemode",
      toolCallId: "cap",
      isError: false,
      result: { content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\ndone" }] },
    });
    const capTree = new CodemodePresentation(captureStore, new Map(), layout, skin, extras)
      .tree(captureStore.get("cap")!, t1, 90, true, dir, "ctrl+o")
      .join("\n");
    assert.ok(capTree.includes("CAPTURE-END"));
    assert.ok(stripTerminalSequences(capTree).replace(/\s+/gu, "").includes(longPath));

    // Narrow 80-col /inspect Calls tab reaches the final detail line when scrolled to the bottom.
    const detailLines = Array.from({ length: 12 }, (_, idx) => (idx === 11 ? "FINAL-DETAIL-LINE" : `detail-${idx}`));
    const frame = skin.inspectorFrame(
      {
        title: "Codemode inspector",
        status: "completed",
        durationMs: 100,
        tab: "Calls",
        calls: row.calls,
        formatCallName: (c) => c.name,
        selected: 0,
        scroll: 99,
        detail: detailLines,
        footer: ["Tab: view", "Esc: close"],
        width: 80,
        height: 10,
      },
      {
        theme: t1,
        noColor: true,
        fg: (_tok, s) => s,
        bg: (_tok, s) => s,
        bold: (s) => s,
      },
    );
    assert.match(frame.join("\n"), /FINAL-DETAIL-LINE/);

    if (skin !== antigravityToolPresentation) {
      // Inspector frame maps pending, interrupted, timed_out, and unknown statuses instead of hardcoding failed.
      for (const [status, expectedTone] of [
        ["pending", "accent"],
        ["interrupted", "warning"],
        ["timed_out", "warning"],
        ["unknown", "warning"],
      ] as const) {
        const captureTheme = {
          ...t1,
          fg: (tok: string, s: string) => `<${tok}>${s}</${tok}>`,
          bold: (s: string) => s,
          getBgAnsi: () => "",
          getFgAnsi: () => "",
          getColorMode: () => "256color" as const,
        } as unknown as Theme;
        const inspectorLines = skin.inspectorFrame(
          {
            title: "Codemode inspector",
            status,
            durationMs: 10,
            tab: "Script",
            calls: [],
            formatCallName: (c) => c.name,
            selected: 0,
            scroll: 0,
            detail: ["code"],
            footer: ["Tab: view", "Esc: close"],
            width: 90,
            height: 8,
          },
          {
            theme: captureTheme,
            noColor: false,
            fg: (tok, s) => `<${tok}>${s}</${tok}>`,
            bg: (_tok, s) => s,
            bold: (s) => s,
          },
        );
        const titleRow = inspectorLines[1] ?? "";
        assert.match(
          titleRow,
          new RegExp(`<${expectedTone}>[^<]+</${expectedTone}>\\s+(?:Codemode|Code Mode) inspector`),
          `${skin.cacheId} inspector ${status} title marker should use ${expectedTone}, got ${titleRow}`,
        );
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP preview counts omitted items across 200-item cap and wrapped transcript lines, and falls back on JSON highlighter error", () => {
  const plainTheme = {
    fg: (_tok: string, s: string) => s,
    bold: (s: string) => s,
    getColorMode: () => "truecolor" as const,
  } as unknown as Theme;
  const taggedTheme = {
    fg: (tok: string, s: string) => `<${tok}>${s}</${tok}>`,
    bold: (s: string) => s,
    getColorMode: () => "truecolor" as const,
  } as unknown as Theme;

  // 240-resource listing sliced to 200 items still reports the 40 omitted items in expanded transcript view.
  const largeListPreview = prepareRemotePreview({
    toolName: "list_mcp_resources",
    args: {},
    result: {
      content: [{
        type: "text",
        text: JSON.stringify({
          resources: Array.from({ length: 240 }, (_, i) => ({
            uri: `docs://r/${i}`,
            name: `r${i}`,
          })),
        }),
      }],
    },
    isPartial: false,
    isError: false,
    executionStarted: true,
    showImages: false,
  });
  assert.equal(largeListPreview.summary, "240 resources");
  const largeTranscriptLines = renderRemotePreviewBody({
    preview: largeListPreview,
    skin: codexToolPresentation,
    theme: plainTheme,
    width: 80,
    expanded: true,
    isPartial: false,
    showImages: false,
    expandKeys: "ctrl+o",
    surface: "transcript",
  });
  assert.ok(largeTranscriptLines.some((line) => line.includes("+40 more items")), largeTranscriptLines.slice(-5).join("\n"));

  // Wrapped items exceeding EXPANDED_DIRECT_VISUAL_LINES (500) count omitted items, not visual rows.
  const wrappedPreview = prepareRemotePreview({
    toolName: "list_mcp_resources",
    args: {},
    result: {
      content: [{
        type: "text",
        text: JSON.stringify({
          resources: Array.from({ length: 180 }, (_, i) => ({
            uri: `docs://example.local/very-long-resource-segment/item-${i}-trailing`,
            name: `r${i}`,
          })),
        }),
      }],
    },
    isPartial: false,
    isError: false,
    executionStarted: true,
    showImages: false,
  });
  const wrappedTranscriptLines = renderRemotePreviewBody({
    preview: wrappedPreview,
    skin: codexToolPresentation,
    theme: plainTheme,
    width: 24,
    expanded: true,
    isPartial: false,
    showImages: false,
    expandKeys: "ctrl+o",
    surface: "transcript",
  });
  assert.ok(wrappedTranscriptLines.some((line) => line.includes("+55 more items")), wrappedTranscriptLines.slice(-5).join("\n"));

  const jsonPreview = prepareRemotePreview({
    toolName: "mcp__demo__ping",
    args: {},
    result: { content: [{ type: "text", text: '{"ok":true}' }] },
    isPartial: false,
    isError: false,
    executionStarted: true,
    showImages: false,
  });
  const fallbackLines = renderRemotePreviewBody({
    preview: jsonPreview,
    highlightJson: () => { throw new Error("highlight boom"); },
    skin: codexToolPresentation,
    theme: taggedTheme,
    width: 60,
    expanded: true,
    isPartial: false,
    showImages: false,
    expandKeys: "ctrl+o",
    surface: "transcript",
  });
  assert.ok(fallbackLines.some((line) => line.includes("<toolOutput>")), fallbackLines.join("\n"));
});
