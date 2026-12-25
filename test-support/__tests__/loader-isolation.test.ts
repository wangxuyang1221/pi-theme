import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import * as piAi from "@earendil-works/pi-ai";
import * as piAiProvidersAll from "@earendil-works/pi-ai/providers/all";
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import * as piTui from "@earendil-works/pi-tui";
import { loadPluginRegistry } from "../../scripts/plugins.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const requireFromCodingAgent = createRequire(
  resolve(repoRoot, "node_modules/@earendil-works/pi-coding-agent/package.json"),
);
const { createJiti } = requireFromCodingAgent("jiti") as {
  createJiti: (
    id: string,
    opts?: Record<string, unknown>,
  ) => { import: (id: string, opts?: { default?: boolean }) => Promise<unknown> };
};

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("bundled jiti virtual module isolation and lazy deferred chunks", () => {
  test("loads all 6 built extensions via jiti virtualModules without bypassing to node_modules and hits fsCache", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "pi-ext-jiti-cache-"));
    tempDirs.push(cacheDir);

    const sentinelVersion = "0.0.0-virtual-sentinel";
    const virtualAccessLog: string[] = [];
    const wrapSentinel = <T extends object>(name: string, target: T, overrides: Record<string, unknown> = {}): T =>
      new Proxy(target, {
        get(obj, prop, receiver) {
          if (typeof prop === "string") {
            virtualAccessLog.push(`${name}.${prop}`);
            if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
              return overrides[prop];
            }
          }
          return Reflect.get(obj, prop, receiver);
        },
      });

    const virtualModules = {
      "@earendil-works/pi-coding-agent": wrapSentinel("pi-coding-agent", piCodingAgent, {
        VERSION: sentinelVersion,
      }),
      "@earendil-works/pi-tui": wrapSentinel("pi-tui", piTui),
      "@earendil-works/pi-ai": wrapSentinel("pi-ai", piAi),
      "@earendil-works/pi-ai/providers/all": wrapSentinel("pi-ai/providers/all", piAiProvidersAll),
    };

    const plugins = loadPluginRegistry(repoRoot);
    const jitiCold = createJiti(import.meta.url, {
      moduleCache: false,
      fsCache: cacheDir,
      tryNative: false,
      virtualModules,
    });

    const expectedNamedExports: Record<string, Record<string, (val: unknown) => boolean>> = {
      "antigravity-ui": { ANTIGRAVITY_THEME_NAME: (v) => v === "antigravity-pi" },
      "claude-code-ui": { CLAUDE_THEME_NAME: (v) => v === "claude-code" },
      "codex-ui": { CODEX_THEME_NAME: (v) => v === "codex-pi" },
      "fast-mode": { createFastModeExtension: (v) => typeof v === "function" && typeof (v as () => unknown)() === "function" },
      "file-opener": { createFileOpenerExtension: (v) => typeof v === "function" && typeof (v as () => unknown)() === "function" },
      "inline-skills": {},
    };

    for (const { name } of plugins) {
      const entryPath = resolve(repoRoot, "extensions", name, "dist/index.js");
      const ns = (await jitiCold.import(entryPath)) as Record<string, unknown>;
      expect(typeof ns.default, `${name} should export a default factory`).toBe("function");
      const expected = expectedNamedExports[name] ?? {};
      for (const [exportName, predicate] of Object.entries(expected)) {
        expect(predicate(ns[exportName]), `${name} named export ${exportName}`).toBe(true);
      }
      expect(Object.keys(ns).sort()).toEqual(["default", ...Object.keys(expected)].sort());
    }

    // Confirm jiti transpiled and cached the thin ESM shims rather than bypassing via native import().
    const cachedFiles = readdirSync(cacheDir);
    expect(cachedFiles.length).toBeGreaterThanOrEqual(plugins.length);

    // Confirm the virtual host modules were actually bound (not duplicated from repo node_modules).
    expect(virtualAccessLog.some((entry) => entry.startsWith("pi-coding-agent."))).toBe(true);

    // Warm pass with a fresh jiti instance reuses the exact same cache directory without creating new files.
    const jitiWarm = createJiti(import.meta.url, {
      moduleCache: false,
      fsCache: cacheDir,
      tryNative: false,
      virtualModules,
    });
    for (const { name } of plugins) {
      const entryPath = resolve(repoRoot, "extensions", name, "dist/index.js");
      const factory = await jitiWarm.import(entryPath, { default: true });
      expect(typeof factory).toBe("function");
    }
    expect(readdirSync(cacheDir).sort()).toEqual(cachedFiles.sort());
  });

  test("theme and companion deferred chunks stay unloaded on empty startup and reuse virtual host modules on first use", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "pi-ext-jiti-deferred-"));
    tempDirs.push(cacheDir);

    let highlightCalls = 0;
    const virtualModules = {
      "@earendil-works/pi-coding-agent": new Proxy(piCodingAgent, {
        get(obj, prop, receiver) {
          if (prop === "highlightCode") {
            return (code: string) => {
              highlightCalls += 1;
              return code.split("\n");
            };
          }
          return Reflect.get(obj, prop, receiver);
        },
      }),
      "@earendil-works/pi-tui": piTui,
      "@earendil-works/pi-ai": piAi,
      "@earendil-works/pi-ai/providers/all": piAiProvidersAll,
    };

    const deferredPath = resolve(repoRoot, "extensions/antigravity-ui/dist/deferred.cjs");
    const req = createRequire(import.meta.url);
    delete req.cache[deferredPath];

    const jiti = createJiti(import.meta.url, {
      moduleCache: false,
      fsCache: cacheDir,
      tryNative: false,
      virtualModules,
    });

    const antigravityFactory = (await jiti.import(
      resolve(repoRoot, "extensions/antigravity-ui/dist/index.js"),
      { default: true },
    )) as (pi: unknown) => void;

    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const toolRenderers: Array<(name: string, next: () => unknown) => unknown> = [];
    let markdownTransformer: ((md: string, ctx: unknown) => string) | undefined;

    const fakePi = {
      events: { on: () => {}, emit: () => {} },
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerTool: () => {},
      registerToolRenderer: (fn: (name: string, next: () => unknown) => unknown) => {
        toolRenderers.push(fn);
      },
      registerCommand: () => {},
      registerMarkdownTransformer: (fn: (md: string, ctx: unknown) => string) => {
        markdownTransformer = fn;
      },
      getThinkingLevel: () => "medium",
      getSettings: () => ({}),
      getSessionName: () => undefined,
    };

    antigravityFactory(fakePi);

    // Pi seeds fresh sessions (including --no-session) with metadata entries before session_start.
    // Metadata-only entries must NOT eagerly load dist/deferred.cjs.
    const metadataOnlyEntries = [
      { type: "model_change", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:00Z", provider: "openai-codex", modelId: "gpt-5.4" },
      { type: "thinking_level_change", id: "e2", parentId: "e1", timestamp: "2026-01-01T00:00:00Z", thinkingLevel: "medium" },
    ];
    const emptyCtx = {
      mode: "tui",
      cwd: repoRoot,
      model: undefined,
      isIdle: () => true,
      sessionManager: { buildContextEntries: () => metadataOnlyEntries, getCwd: () => repoRoot },
      ui: {
        theme: { name: "antigravity-pi", fg: (_c: string, t: string) => t, bold: (t: string) => t },
        getTheme: () => undefined,
        setTheme: () => ({ success: true }),
        setHeader: () => {},
        setEditorComponent: () => {},
        setFooter: () => {},
        setWidget: () => {},
        setWorkingVisible: () => {},
        setHiddenThinkingLabel: () => {},
        setTitle: () => {},
        notify: () => {},
      },
    };
    for (const fn of handlers.get("session_start") ?? []) {
      fn({ reason: "startup" }, emptyCtx);
    }
    expect(req.cache[deferredPath], "deferred.cjs should remain unloaded on empty session_start").toBeUndefined();

    // First deferred call (markdown transformation or tool renderer lookup) loads deferred.cjs synchronously
    // and receives the exact virtual host module proxy.
    expect(markdownTransformer?.("hello", { messageType: "assistant" })).toBe("✦ hello");
    expect(req.cache[deferredPath], "deferred.cjs should load on first deferred use").toBeDefined();

    const resolvedRenderer = toolRenderers[0]?.("grep", () => undefined);
    expect(resolvedRenderer).toBeDefined();

    // Verify deferred chunk invokes the virtual highlightCode sentinel rather than a duplicate module.
    const powershellRenderer = toolRenderers[0]?.("powershell", () => undefined) as {
      renderCall?: (args: Record<string, unknown>, theme: unknown, ctx: unknown) => { render: (w: number) => string[] };
    };
    expect(powershellRenderer?.renderCall).toBeTypeOf("function");
    const themeStub = {
      name: "antigravity-pi",
      appearance: "dark",
      fg: (_c: string, t: string) => t,
      bg: (_c: string, t: string) => t,
      bold: (t: string) => t,
      italic: (t: string) => t,
      underline: (t: string) => t,
      dim: (t: string) => t,
      getFgAnsi: () => "",
      getBgAnsi: () => "",
    };
    const comp = powershellRenderer.renderCall!(
      { command: "Get-ChildItem" },
      themeStub,
      { state: {}, outputPad: 0, executionStarted: true, expanded: false, cwd: repoRoot },
    );
    comp.render(80);
    expect(highlightCalls).toBeGreaterThan(0);
  });

  test("file-opener and fast-mode deferred chunks stay unloaded on empty startup and load on first command or turn", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "pi-ext-jiti-companions-"));
    const emptyAgentDir = mkdtempSync(join(tmpdir(), "pi-ext-empty-agent-"));
    tempDirs.push(cacheDir, emptyAgentDir);

    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevOffline = process.env.PI_OFFLINE;
    process.env.PI_CODING_AGENT_DIR = emptyAgentDir;
    process.env.PI_OFFLINE = "1";

    const req = createRequire(import.meta.url);
    const fileOpenerDeferred = resolve(repoRoot, "extensions/file-opener/dist/deferred.cjs");
    const fastModeDeferred = resolve(repoRoot, "extensions/fast-mode/dist/deferred.cjs");
    delete req.cache[fileOpenerDeferred];
    delete req.cache[fastModeDeferred];

    try {
      const jiti = createJiti(import.meta.url, {
        moduleCache: false,
        fsCache: cacheDir,
        tryNative: false,
        virtualModules: {
          "@earendil-works/pi-coding-agent": piCodingAgent,
          "@earendil-works/pi-tui": piTui,
          "@earendil-works/pi-ai": piAi,
          "@earendil-works/pi-ai/providers/all": piAiProvidersAll,
        },
      });

      const fileOpenerFactory = (await jiti.import(
        resolve(repoRoot, "extensions/file-opener/dist/index.js"),
        { default: true },
      )) as (pi: unknown) => void;
      const fastModeFactory = (await jiti.import(
        resolve(repoRoot, "extensions/fast-mode/dist/index.js"),
        { default: true },
      )) as (pi: unknown) => void;

      const makePi = () => {
        const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
        const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
        const registeredProviders = new Map<string, unknown>();
        return {
          events: { on: () => {}, emit: () => {} },
          on: (event: string, fn: (...args: unknown[]) => unknown) => {
            const list = handlers.get(event) ?? [];
            list.push(fn);
            handlers.set(event, list);
          },
          registerCommand: (name: string, cmd: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
            commands.set(name, cmd);
          },
          registerFlag: () => {},
          getFlag: () => undefined,
          registerShortcut: () => {},
          registerProvider: (provider: { id: string }) => {
            registeredProviders.set(provider.id, provider);
          },
          unregisterProvider: (id: string) => {
            registeredProviders.delete(id);
          },
          emit: (event: string, ...args: unknown[]) => {
            for (const fn of handlers.get(event) ?? []) fn(...args);
          },
          commands,
          registeredProviders,
        };
      };

      // 1. file-opener: empty session with no config file keeps deferred.cjs unloaded even after setImmediate.
      const foPi = makePi();
      fileOpenerFactory(foPi);
      const notices: string[] = [];
      const foCtx = {
        mode: "tui",
        hasUI: true,
        cwd: repoRoot,
        sessionManager: { getCwd: () => repoRoot, buildContextEntries: () => [] },
        ui: { setWidget: () => {}, notify: (msg: string) => notices.push(msg) },
      };
      foPi.emit("session_start", { reason: "startup" }, foCtx);
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
      expect(req.cache[fileOpenerDeferred], "file-opener deferred.cjs should stay unloaded on empty startup").toBeUndefined();

      await foPi.commands.get("open")!.handler("status", foCtx);
      expect(req.cache[fileOpenerDeferred], "file-opener deferred.cjs should load on first /open status").toBeDefined();
      expect(notices.some((n) => n.includes("file-opener |"))).toBe(true);
      foPi.emit("session_shutdown", { reason: "exit" }, foCtx);

      // 2. fast-mode: eligible OAuth model on session_start (even offline) keeps deferred.cjs unloaded until turn_start.
      const fmPi = makePi();
      fastModeFactory(fmPi);
      const codexModel = {
        id: "gpt-5.4",
        provider: "openai-codex",
        api: "openai-codex-responses",
        baseUrl: "https://chatgpt.com/backend-api",
      };
      const fmCtx = {
        mode: "tui",
        hasUI: true,
        model: codexModel,
        signal: new AbortController().signal,
        sessionManager: { getSessionId: () => "sess-1" },
        modelRegistry: {
          getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
          isUsingOAuth: () => true,
          getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
          getRegisteredProviderConfig: () => undefined,
          getRegisteredNativeProvider: (id: string) => fmPi.registeredProviders.get(id),
        },
        ui: { setStatus: () => {}, notify: () => {} },
      };
      fmPi.emit("session_start", { reason: "startup" }, fmCtx);
      await Promise.resolve();
      expect(fmPi.registeredProviders.has("openai-codex")).toBe(true);
      expect(req.cache[fastModeDeferred], "fast-mode deferred.cjs should stay unloaded on session_start").toBeUndefined();

      fmPi.emit("turn_start", {}, fmCtx);
      expect(req.cache[fastModeDeferred], "fast-mode deferred.cjs should load on first turn_start").toBeDefined();
      fmPi.emit("session_shutdown", { reason: "exit" }, fmCtx);
      expect(fmPi.registeredProviders.has("openai-codex")).toBe(false);
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevOffline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = prevOffline;
    }
  });
});
