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
});
