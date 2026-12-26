import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { describe, test, vi } from "vitest";
import {
  SERVICE_TIER_PROBE,
  SERVICE_TIER_STATUS_KEY,
  type ServiceTierProbePayload,
} from "../../../shared/ui/service-tier.js";
import { createFastModeExtension } from "../src/index.js";

function makeFakeJwt(accountId: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_user_id: "usr_cmd" } }),
  ).toString("base64url");
  return `${header}.${body}.sig`;
}

function makeModel(id: string, provider = "openai-codex", api = "openai-codex-responses"): Model<Api> {
  return {
    id,
    name: id,
    api,
    provider,
    baseUrl: provider === "openai-codex" ? "https://chatgpt.com/backend-api" : "https://api.openai.com/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 272_000,
    maxTokens: 128_000,
  } as Model<Api>;
}

function createFakeHost(options: {
  model?: Model<Api>;
  cliTierFlag?: string;
  selectAnswer?: (title: string, items: string[]) => string | undefined;
  foreignProvider?: Provider;
}) {
  const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
  const hooks = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<string, {
    description?: string;
    getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
    handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
  }>();
  const flags = new Map<string, unknown>();
  const shortcuts = new Map<string, unknown>();
  const registeredProviders = new Map<string, Provider>();
  if (options.foreignProvider) {
    registeredProviders.set(options.foreignProvider.id, options.foreignProvider);
  }
  const notifications: Array<{ text: string; level?: string }> = [];
  const statuses = new Map<string, string | undefined>();
  const selectCalls: Array<{ title: string; items: string[] }> = [];

  const token = makeFakeJwt("acct_lifecycle");
  let currentModel: Model<Api> | undefined = options.model ?? makeModel("gpt-6.2-sol");

  const registry = {
    authStorage: {
      get: () => ({ type: "oauth", access: token, accountId: "acct_lifecycle" }),
      getCredentialSource: () => "stored",
      hasRuntimeOverride: () => false,
    },
    getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
    isUsingOAuth: () => true,
    getProvider: (id: string) => ({ id, auth: { oauth: { isSubscription: true } } }),
    getProviderAuth: async () => ({ auth: { apiKey: token }, source: "OAuth" }),
    getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: token }),
    getRegisteredProviderConfig: () => undefined,
    getRegisteredNativeProvider: (id: string) => registeredProviders.get(id),
  } as unknown as ModelRegistry;

  const pi = {
    events: {
      on: (name: string, fn: (payload: unknown) => void) => {
        let set = eventListeners.get(name);
        if (!set) {
          set = new Set();
          eventListeners.set(name, set);
        }
        set.add(fn);
        return () => set?.delete(fn);
      },
      emit: (name: string, payload: unknown) => {
        for (const fn of eventListeners.get(name) ?? []) {
          fn(payload);
        }
      },
    },
    on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
    },
    registerCommand: (name: string, def: {
      description?: string;
      getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
      handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
    }) => {
      commands.set(name, def);
    },
    registerFlag: (name: string, def: unknown) => {
      flags.set(name, def);
    },
    getFlag: (name: string) => (name === "service-tier" ? options.cliTierFlag : undefined),
    registerShortcut: (key: string, def: unknown) => {
      shortcuts.set(key, def);
    },
    registerProvider: (provider: Provider) => {
      registeredProviders.set(provider.id, provider);
    },
    unregisterProvider: (id: string) => {
      registeredProviders.delete(id);
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    mode: "tui" as const,
    hasUI: true,
    get model() {
      return currentModel;
    },
    modelRegistry: registry,
    sessionManager: {
      getSessionId: () => "sess_lifecycle",
    },
    ui: {
      notify: (text: string, level?: string) => {
        notifications.push({ text, level });
      },
      setStatus: (key: string, text: string | undefined) => {
        statuses.set(key, text);
      },
      select: async (title: string, items: string[]) => {
        selectCalls.push({ title, items: [...items] });
        return options.selectAnswer?.(title, items);
      },
    },
  } as unknown as ExtensionCommandContext;

  const emitHook = async (name: string, event: Record<string, unknown> = {}) => {
    const results: unknown[] = [];
    for (const fn of hooks.get(name) ?? []) {
      results.push(await fn(event, ctx));
    }
    return results;
  };

  return {
    pi,
    ctx,
    commands,
    flags,
    shortcuts,
    registeredProviders,
    notifications,
    statuses,
    selectCalls,
    emitHook,
    setModel: (next: Model<Api> | undefined) => {
      currentModel = next;
    },
  };
}

describe("fast-mode commands, owner election, CLI override, and restart recovery", () => {
  test("elects a single owner on duplicate install and warns once on session_start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fast-mode-dup-"));
    const configPath = join(dir, "fast-mode.json");
    try {
      const host = createFakeHost({});
      const factory = createFastModeExtension({
        settings: { getConfigPath: () => configPath },
        isOffline: () => true,
        builtinProvidersLoader: () => builtinProviders(),
      });

      factory(host.pi);
      factory(host.pi);

      assert.equal(host.commands.has("fast"), true);
      await host.emitHook("session_start", { reason: "startup" });
      assert.equal(host.notifications.filter((n) => /Duplicate fast-mode/i.test(n.text)).length, 1);

      // Probe returns active handle from first instance
      const probe: ServiceTierProbePayload = { protocol: 1 };
      host.pi.events.emit(SERVICE_TIER_PROBE, probe);
      assert.ok(probe.handle);
      await host.emitHook("session_shutdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("filters /fast picker to account+model choices, supports leaf-safe completions, and persists across restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fast-mode-picker-"));
    const configPath = join(dir, "fast-mode.json");
    try {
      let catalogPayload: { models: Array<{ slug: string; service_tiers: string[] }> } = {
        models: [
          { slug: "gpt-6.2-sol", service_tiers: ["default", "fast", "ultrafast"] },
          { slug: "gpt-6.2-astra", service_tiers: ["default", "fast"] },
          { slug: "gpt-plain", service_tiers: ["default"] },
        ],
      };

      // Session 1: Pro 200 user picks Ultrafast on gpt-6.2-sol
      const host1 = createFakeHost({
        model: makeModel("gpt-6.2-sol"),
        selectAnswer: (_title, items) => items.find((item) => item.includes("Ultrafast")),
      });
      const ext1 = createFastModeExtension({
        settings: { getConfigPath: () => configPath },
        isOffline: () => false,
        builtinProvidersLoader: () => builtinProviders(),
        getStdoutColumns: () => 100,
        fetchImpl: async () => new Response(JSON.stringify(catalogPayload), { status: 200 }),
      });
      ext1(host1.pi);
      await host1.emitHook("session_start", { reason: "startup" });
      await new Promise((r) => setTimeout(r, 20));

      // Cold startup without fast-mode.json defaults to Fast (priority) on supported models without jumping to Ultrafast
      const initialProbe: ServiceTierProbePayload = { protocol: 1 };
      host1.pi.events.emit(SERVICE_TIER_PROBE, initialProbe);
      assert.equal(initialProbe.handle?.getActive(), "priority");
      assert.ok(host1.statuses.get(SERVICE_TIER_STATUS_KEY)?.includes("fast"));

      const fastCmd = host1.commands.get("fast")!;
      // Leaf-safe completions return null on exact subcommand match
      assert.equal(fastCmd.getArgumentCompletions?.("ultra"), null);
      assert.equal(fastCmd.getArgumentCompletions?.("off"), null);
      assert.equal(fastCmd.getArgumentCompletions?.("fast"), null);
      assert.equal(fastCmd.getArgumentCompletions?.("status"), null);
      const partialMatches = fastCmd.getArgumentCompletions?.("ul");
      assert.ok(partialMatches && partialMatches.some((item) => item.value === "ultra"));

      // Open /fast picker on Pro 200 gpt-6.2-sol (Fast is marked active by default)
      await fastCmd.handler("", host1.ctx);
      assert.equal(host1.selectCalls.length, 1);
      assert.equal(host1.selectCalls[0]!.items.length, 3);
      assert.equal(host1.selectCalls[0]!.items[0]!.includes("Standard"), true);
      assert.equal(host1.selectCalls[0]!.items[0]!.includes("✓"), false);
      assert.equal(host1.selectCalls[0]!.items[1]!.includes("Fast"), true);
      assert.equal(host1.selectCalls[0]!.items[1]!.includes("✓"), true);
      assert.equal(host1.selectCalls[0]!.items[2]!.includes("Ultrafast"), true);
      assert.equal(host1.selectCalls[0]!.items[2]!.includes("✓"), false);

      // Active tier is now ultrafast and persisted to disk
      const probe1: ServiceTierProbePayload = { protocol: 1 };
      host1.pi.events.emit(SERVICE_TIER_PROBE, probe1);
      assert.equal(probe1.handle?.getActive(), "ultrafast");
      assert.ok(host1.statuses.get(SERVICE_TIER_STATUS_KEY)?.includes("ultrafast"));
      assert.equal(JSON.parse(readFileSync(configPath, "utf8")).desired, "ultrafast");

      // Switch to gpt-6.2-astra (Fast-only): sticky intent silently resolves to priority
      host1.setModel(makeModel("gpt-6.2-astra"));
      await host1.emitHook("model_select", { model: host1.ctx.model });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(probe1.handle?.getActive(), "priority");
      assert.ok(host1.statuses.get(SERVICE_TIER_STATUS_KEY)?.includes("fast"));
      // Still persisted as ultrafast on disk
      assert.equal(JSON.parse(readFileSync(configPath, "utf8")).desired, "ultrafast");

      // Switch to gpt-plain (Standard-only): /fast shows info notice and does NOT open picker
      host1.setModel(makeModel("gpt-plain"));
      await host1.emitHook("model_select", { model: host1.ctx.model });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(probe1.handle?.getActive(), undefined);
      assert.equal(host1.statuses.get(SERVICE_TIER_STATUS_KEY), undefined);
      await fastCmd.handler("", host1.ctx);
      assert.equal(host1.selectCalls.length, 1);
      assert.equal(host1.notifications.some((n) => /unavailable/i.test(n.text)), true);

      await host1.emitHook("session_shutdown");

      // Session 2 (restart after account downgrade Pro 200 -> Pro 100):
      // Memory-only catalog fetches fresh Pro 100 catalog where gpt-6.2-sol only has priority.
      catalogPayload = {
        models: [{ slug: "gpt-6.2-sol", service_tiers: ["default", "fast"] }],
      };
      const host2 = createFakeHost({ model: makeModel("gpt-6.2-sol") });
      const ext2 = createFastModeExtension({
        settings: { getConfigPath: () => configPath },
        isOffline: () => false,
        builtinProvidersLoader: () => builtinProviders(),
        getStdoutColumns: () => 100,
        fetchImpl: async () => new Response(JSON.stringify(catalogPayload), { status: 200 }),
      });
      ext2(host2.pi);
      await host2.emitHook("session_start", { reason: "startup" });
      // Wait briefly for initial background catalog refresh
      await new Promise((r) => setTimeout(r, 20));

      const probe2: ServiceTierProbePayload = { protocol: 1 };
      host2.pi.events.emit(SERVICE_TIER_PROBE, probe2);
      assert.equal(probe2.handle?.getActive(), "priority");
      await host2.emitHook("session_shutdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("defaults to priority on cold non-TUI turn without settings, respects /fast off across restart, and honors --service-tier default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fast-mode-default-priority-"));
    const configPath = join(dir, "fast-mode.json");
    try {
      const catalogJson = JSON.stringify({
        models: [{ slug: "gpt-6.2-sol", service_tiers: ["default", "fast", "ultrafast"] }],
      });

      // 1. Cold non-TUI session with no fast-mode.json injects service_tier: "priority" on first turn
      const headlessHost = createFakeHost({ model: makeModel("gpt-6.2-sol") });
      (headlessHost.ctx as unknown as { mode: string; hasUI: boolean }).mode = "rpc";
      (headlessHost.ctx as unknown as { mode: string; hasUI: boolean }).hasUI = false;
      const ext1 = createFastModeExtension({
        settings: { getConfigPath: () => configPath },
        isOffline: () => false,
        builtinProvidersLoader: () => builtinProviders(),
        fetchImpl: async () => new Response(catalogJson, { status: 200 }),
      });
      ext1(headlessHost.pi);
      await headlessHost.emitHook("session_start", { reason: "startup" });

      const ac = new AbortController();
      (headlessHost.ctx as unknown as { signal?: AbortSignal }).signal = ac.signal;
      await headlessHost.emitHook("turn_start");
      const wrapped = (
        headlessHost.ctx.modelRegistry as unknown as { getRegisteredNativeProvider: (id: string) => Provider }
      ).getRegisteredNativeProvider("openai-codex");
      const sentBodies: Array<Record<string, unknown>> = [];
      const sse = `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_default_fast", status: "completed", service_tier: "priority", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })}\n\ndata: [DONE]\n\n`;
      const opts: Record<string, unknown> = {
        apiKey: makeFakeJwt("acct_lifecycle"),
        sessionId: "sess_lifecycle",
        signal: ac.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p: unknown) => p,
        fetch: async (_url: unknown, init?: RequestInit) => {
          const raw = init?.body;
          const jsonText = typeof raw === "string"
            ? raw
            : raw instanceof Uint8Array || Buffer.isBuffer(raw)
              ? (() => {
                  const buf = Buffer.from(raw);
                  try {
                    return zstdDecompressSync(buf).toString("utf8");
                  } catch {
                    return buf.toString("utf8");
                  }
                })()
              : "{}";
          sentBodies.push(JSON.parse(jsonText) as Record<string, unknown>);
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
        },
      };
      for await (const _ev of wrapped.streamSimple(
        headlessHost.ctx.model!,
        { messages: [{ role: "user", content: "hi", timestamp: 1 }] } as never,
        opts as never,
      )) {
        // Drain async stream events.
      }
      assert.equal(sentBodies.length, 1);
      assert.equal(sentBodies[0]!.service_tier, "priority");

      // 2. --service-tier default overrides unconfigured default Fast without writing fast-mode.json
      const cliOffHost = createFakeHost({ model: makeModel("gpt-6.2-sol"), cliTierFlag: "default" });
      const extCliOff = createFastModeExtension({
        settings: { getConfigPath: () => configPath },
        isOffline: () => false,
        builtinProvidersLoader: () => builtinProviders(),
        fetchImpl: async () => new Response(catalogJson, { status: 200 }),
      });
      extCliOff(cliOffHost.pi);
      await cliOffHost.emitHook("session_start", { reason: "startup" });
      await new Promise((r) => setTimeout(r, 20));
      const cliOffProbe: ServiceTierProbePayload = { protocol: 1 };
      cliOffHost.pi.events.emit(SERVICE_TIER_PROBE, cliOffProbe);
      assert.equal(cliOffProbe.handle?.getActive(), undefined);
      await cliOffHost.emitHook("session_shutdown");

      // 3. Explicit /fast off persists desired: "default" and stays off after restart
      await headlessHost.commands.get("fast")!.handler("off", headlessHost.ctx);
      assert.equal(JSON.parse(readFileSync(configPath, "utf8")).desired, "default");
      await headlessHost.emitHook("session_shutdown");

      const restartedHost = createFakeHost({ model: makeModel("gpt-6.2-sol") });
      const ext2 = createFastModeExtension({
        settings: { getConfigPath: () => configPath },
        isOffline: () => false,
        builtinProvidersLoader: () => builtinProviders(),
        fetchImpl: async () => new Response(catalogJson, { status: 200 }),
      });
      ext2(restartedHost.pi);
      await restartedHost.emitHook("session_start", { reason: "startup" });
      await new Promise((r) => setTimeout(r, 20));
      const restartedProbe: ServiceTierProbePayload = { protocol: 1 };
      restartedHost.pi.events.emit(SERVICE_TIER_PROBE, restartedProbe);
      assert.equal(restartedProbe.handle?.getActive(), undefined);
      assert.equal(restartedHost.statuses.get(SERVICE_TIER_STATUS_KEY), undefined);
      await restartedHost.emitHook("session_shutdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("applies --service-tier CLI flag without overwriting disk and registers opt-in shortcut from settings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fast-mode-cli-"));
    const configPath = join(dir, "fast-mode.json");
    try {
      writeFileSync(
        configPath,
        JSON.stringify({ version: 1, desired: "default", shortcut: "ctrl+shift+f", iconStyle: "unicode" }),
        "utf8",
      );

      const host = createFakeHost({
        model: makeModel("gpt-6.2-sol"),
        cliTierFlag: "priority",
      });
      const ext = createFastModeExtension({
        settings: { getConfigPath: () => configPath },
        isOffline: () => false,
        builtinProvidersLoader: () => builtinProviders(),
        fetchImpl: async () =>
          new Response(JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["default", "fast", "ultrafast"] }] }), { status: 200 }),
      });
      ext(host.pi);
      assert.equal(host.shortcuts.has("ctrl+shift+f"), true);

      await host.emitHook("session_start", { reason: "startup" });
      await new Promise((r) => setTimeout(r, 20));

      const probe: ServiceTierProbePayload = { protocol: 1 };
      host.pi.events.emit(SERVICE_TIER_PROBE, probe);
      assert.equal(probe.handle?.getActive(), "priority");
      assert.equal(probe.handle?.getIconStyle?.(), "unicode");
      // Disk file remains untouched ("default") because --service-tier is session-only
      assert.equal(JSON.parse(readFileSync(configPath, "utf8")).desired, "default");

      await host.emitHook("session_shutdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("withholds acceleration when another extension owns the provider and discards stale /fast ultra after model switch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fast-mode-guard-"));
    const configPath = join(dir, "fast-mode.json");
    try {
      // Foreign extension owns openai-codex -> menu & badge stay unavailable.
      const foreign = { id: "openai-codex" } as Provider;
      const hostForeign = createFakeHost({ model: makeModel("gpt-6.2-sol"), foreignProvider: foreign });
      let foreignFetches = 0;
      const extForeign = createFastModeExtension({
        settings: { getConfigPath: () => configPath },
        isOffline: () => false,
        builtinProvidersLoader: () => builtinProviders(),
        fetchImpl: async () => {
          foreignFetches += 1;
          return new Response(
            JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["default", "fast", "ultrafast"] }] }),
            { status: 200 },
          );
        },
      });
      extForeign(hostForeign.pi);
      await hostForeign.emitHook("session_start", { reason: "startup" });
      await hostForeign.commands.get("fast")!.handler("", hostForeign.ctx);
      assert.equal(foreignFetches, 0);
      assert.equal(hostForeign.selectCalls.length, 0);
      assert.equal(hostForeign.notifications.some((n) => /unavailable/i.test(n.text)), true);
      await hostForeign.emitHook("session_shutdown");

      // /fast ultra awaits slow catalog on Sol while user switches to Astra -> stale command must NOT persist ultrafast.
      let releaseFetch!: () => void;
      const fetchGate = new Promise<void>((resolve) => {
        releaseFetch = resolve;
      });
      const hostStale = createFakeHost({ model: makeModel("gpt-6.2-sol") });
      const extStale = createFastModeExtension({
        settings: { getConfigPath: () => configPath },
        isOffline: () => false,
        builtinProvidersLoader: () => builtinProviders(),
        fetchImpl: async () => {
          await fetchGate;
          return new Response(
            JSON.stringify({
              models: [
                { slug: "gpt-6.2-sol", service_tiers: ["default", "fast", "ultrafast"] },
                { slug: "gpt-6.2-astra", service_tiers: ["default", "fast"] },
              ],
            }),
            { status: 200 },
          );
        },
      });
      extStale(hostStale.pi);
      await hostStale.emitHook("session_start", { reason: "startup" });

      const pendingCmd = hostStale.commands.get("fast")!.handler("ultra", hostStale.ctx);
      // User switches to Fast-only Astra while /fast ultra is awaiting catalog
      hostStale.setModel(makeModel("gpt-6.2-astra"));
      await hostStale.emitHook("model_select", { model: hostStale.ctx.model });
      releaseFetch();
      await pendingCmd;

      // Config file must NOT have been written with ultrafast
      let savedDesired: string | undefined;
      try {
        savedDesired = (JSON.parse(readFileSync(configPath, "utf8")) as { desired?: string }).desired;
      } catch {
        savedDesired = undefined;
      }
      assert.equal(savedDesired, undefined);
      await hostStale.emitHook("session_shutdown");

      // Mid-session takeover: another extension replaces openai-codex after startup -> turn_start clears badge & completions.
      {
        const takeoverHost = createFakeHost({ model: makeModel("gpt-6.2-sol") });
        const ext = createFastModeExtension({
          settings: { getConfigPath: () => configPath },
          isOffline: () => false,
          builtinProvidersLoader: () => builtinProviders(),
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["default", "fast", "ultrafast"] }] }),
              { status: 200 },
            ),
        });
        ext(takeoverHost.pi);
        await takeoverHost.emitHook("session_start", { reason: "startup" });
        await new Promise((r) => setTimeout(r, 20));
        await takeoverHost.commands.get("fast")!.handler("fast", takeoverHost.ctx);
        assert.ok(takeoverHost.statuses.get(SERVICE_TIER_STATUS_KEY)?.includes("fast"));

        // Foreign extension takes over openai-codex mid-session
        takeoverHost.pi.registerProvider({ id: "openai-codex" } as Provider);
        await takeoverHost.emitHook("turn_start");
        assert.equal(takeoverHost.statuses.get(SERVICE_TIER_STATUS_KEY), undefined);
        assert.equal(takeoverHost.commands.get("fast")!.getArgumentCompletions?.("ul"), null);
        await takeoverHost.emitHook("session_shutdown");
      }

      // Account A -> B swap on same model during /fast status discards stale Account A status.
      {
        let currentAccount = "acct_A";
        let releaseSwapFetch!: () => void;
        const swapGate = new Promise<void>((resolve) => {
          releaseSwapFetch = resolve;
        });
        const swapHost = createFakeHost({ model: makeModel("gpt-6.2-sol") });
        const dynamicRegistry = swapHost.ctx.modelRegistry as unknown as Record<string, unknown>;
        dynamicRegistry.getApiKeyAndHeaders = async () => ({ ok: true as const, apiKey: makeFakeJwt(currentAccount) });
        dynamicRegistry.getProviderAuth = async () => ({ auth: { apiKey: makeFakeJwt(currentAccount) }, source: "OAuth" });

        const extSwap = createFastModeExtension({
          settings: { getConfigPath: () => configPath },
          isOffline: () => false,
          builtinProvidersLoader: () => builtinProviders(),
          fetchImpl: async () => {
            await swapGate;
            return new Response(
              JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["default", "fast", "ultrafast"] }] }),
              { status: 200 },
            );
          },
        });
        extSwap(swapHost.pi);
        await swapHost.emitHook("session_start", { reason: "startup" });

        const statusPromise = swapHost.commands.get("fast")!.handler("status", swapHost.ctx);
        // Swap account from A to B while awaiting Account A's catalog on the same model
        currentAccount = "acct_B";
        releaseSwapFetch();
        await statusPromise;
        assert.equal(swapHost.notifications.some((n) => /Ultrafast/i.test(n.text)), false);
        await swapHost.emitHook("session_shutdown");
      }

      // Normal foreground turn resolving swapped Standard-only Account B syncs footer badge & completions immediately.
      {
        let activeAcct = "acct_pro200";
        const fgHost = createFakeHost({ model: makeModel("gpt-6.2-sol") });
        const dynReg = fgHost.ctx.modelRegistry as unknown as Record<string, unknown>;
        dynReg.getApiKeyAndHeaders = async () => ({ ok: true as const, apiKey: makeFakeJwt(activeAcct) });
        dynReg.getProviderAuth = async () => ({ auth: { apiKey: makeFakeJwt(activeAcct) }, source: "OAuth" });

        const extFg = createFastModeExtension({
          settings: { getConfigPath: () => configPath },
          isOffline: () => false,
          builtinProvidersLoader: () => builtinProviders(),
          fetchImpl: async (_url, init) => {
            const headers = new Headers(init?.headers);
            const acct = headers.get("chatgpt-account-id");
            const tiers = acct === "acct_pro200" ? ["default", "fast", "ultrafast"] : ["default"];
            return new Response(JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: tiers }] }), { status: 200 });
          },
        });
        extFg(fgHost.pi);
        await fgHost.emitHook("session_start", { reason: "startup" });
        await new Promise((r) => setTimeout(r, 20));
        await fgHost.commands.get("fast")!.handler("ultra", fgHost.ctx);
        assert.ok(fgHost.statuses.get(SERVICE_TIER_STATUS_KEY)?.includes("ultrafast"));

        // Swap account to Standard-only B without changing model, then run a normal foreground turn
        activeAcct = "acct_standard_only";
        const ac = new AbortController();
        (fgHost.ctx as unknown as { signal?: AbortSignal }).signal = ac.signal;
        await fgHost.emitHook("turn_start");
        const wrapped = (fgHost.ctx.modelRegistry as unknown as { getRegisteredNativeProvider: (id: string) => Provider }).getRegisteredNativeProvider("openai-codex");
        const sse = `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_b", status: "completed", service_tier: "default", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })}\n\ndata: [DONE]\n\n`;
        const opts: Record<string, unknown> = {
          apiKey: makeFakeJwt(activeAcct),
          sessionId: "sess_lifecycle",
          signal: ac.signal,
          transport: "sse",
          maxRetries: 0,
          onPayload: async (p: unknown) => p,
          fetch: async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
        };
        for await (const _ev of wrapped.streamSimple(fgHost.ctx.model!, { messages: [{ role: "user", content: "hi", timestamp: 1 }] } as never, opts as never)) {
          // Drain async stream events.
        }
        // Footer badge and `ultra` completion must immediately clear to match Account B (Standard-only)
        assert.equal(fgHost.statuses.get(SERVICE_TIER_STATUS_KEY), undefined);
        assert.equal(fgHost.commands.get("fast")!.getArgumentCompletions?.("ul"), null);

        // Same model switches from OAuth to API key: next foreground turn clears badge & completions before calling base provider
        activeAcct = "acct_pro200";
        await fgHost.commands.get("fast")!.handler("ultra", fgHost.ctx);
        assert.ok(fgHost.statuses.get(SERVICE_TIER_STATUS_KEY)?.includes("ultrafast"));
        dynReg.isUsingOAuth = () => false;
        const ac2 = new AbortController();
        (fgHost.ctx as unknown as { signal?: AbortSignal }).signal = ac2.signal;
        await fgHost.emitHook("turn_start");
        const opts2: Record<string, unknown> = {
          apiKey: makeFakeJwt(activeAcct),
          sessionId: "sess_lifecycle",
          signal: ac2.signal,
          transport: "sse",
          maxRetries: 0,
          onPayload: async (p: unknown) => p,
          fetch: async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
        };
        for await (const _ev of wrapped.streamSimple(fgHost.ctx.model!, { messages: [{ role: "user", content: "hi", timestamp: 2 }] } as never, opts2 as never)) {
          // Drain async stream events.
        }
        assert.equal(fgHost.statuses.get(SERVICE_TIER_STATUS_KEY), undefined);
        assert.equal(fgHost.commands.get("fast")!.getArgumentCompletions?.("ul"), null);
        await fgHost.emitHook("session_shutdown");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reuses in-memory catalog across /new, /resume, /fork with 0 GETs, clears on /reload and quit, and isolates factories", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fast-mode-replace-"));
    const configPath = join(dir, "fast-mode.json");
    writeFileSync(configPath, `${JSON.stringify({ version: 1, desired: "ultrafast" }, null, 2)}\n`, { mode: 0o600 });
    try {
      let fetchCalls = 0;
      const factory = createFastModeExtension({
        settings: { getConfigPath: () => configPath },
        isOffline: () => false,
        builtinProvidersLoader: () => builtinProviders(),
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response(
            JSON.stringify({
              models: [
                { slug: "gpt-6.2-sol", service_tiers: ["default", "fast", "ultrafast"] },
                { slug: "gpt-6.2-astra", service_tiers: ["default", "fast"] },
              ],
            }),
            { status: 200 },
          );
        },
      });

      // Session 1 fetches catalog once and activates ultrafast.
      const host1 = createFakeHost({ model: makeModel("gpt-6.2-sol") });
      factory(host1.pi);
      await host1.emitHook("session_start", { reason: "startup" });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(fetchCalls, 1);
      assert.ok(host1.statuses.get(SERVICE_TIER_STATUS_KEY)?.includes("ultrafast"));

      // /new, /resume, and /fork reuse the shared store with 0 additional GETs and restore badge + picker immediately.
      for (const reason of ["new", "resume", "fork"] as const) {
        await host1.emitHook("session_shutdown", { reason });
        const nextHost = createFakeHost({ model: makeModel("gpt-6.2-sol") });
        factory(nextHost.pi);
        await nextHost.emitHook("session_start", { reason });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(fetchCalls, 1, `expected 0 extra GETs across ${reason}`);
        assert.ok(nextHost.statuses.get(SERVICE_TIER_STATUS_KEY)?.includes("ultrafast"));
        await nextHost.commands.get("fast")!.handler("", nextHost.ctx);
        assert.equal(nextHost.selectCalls.length, 1);
        assert.equal(nextHost.selectCalls[0]!.items.length, 3);
        assert.equal(nextHost.notifications.some((n) => /unavailable/i.test(n.text)), false);
        await nextHost.emitHook("session_shutdown", { reason: "new" });
      }

      // /reload, quit, and unspecified shutdown clear the shared store and trigger a fresh GET.
      for (const reason of ["reload", "quit", undefined] as const) {
        const before: number = fetchCalls;
        const warmHost = createFakeHost({ model: makeModel("gpt-6.2-sol") });
        factory(warmHost.pi);
        await warmHost.emitHook("session_start", { reason: "startup" });
        await new Promise((r) => setTimeout(r, 15));
        const afterWarm: number = fetchCalls;
        await warmHost.emitHook("session_shutdown", reason ? { reason } : {});

        const coldHost = createFakeHost({ model: makeModel("gpt-6.2-sol") });
        factory(coldHost.pi);
        await coldHost.emitHook("session_start", { reason: reason === "reload" ? "reload" : "startup" });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(fetchCalls, afterWarm + 1, `expected fresh GET after shutdown reason=${String(reason)}`);
        assert.ok(fetchCalls >= before + 1);
        await coldHost.emitHook("session_shutdown", { reason: "quit" });
      }

      // Separate createFastModeExtension() instance is completely isolated (must fetch its own catalog).
      const hostWarm = createFakeHost({ model: makeModel("gpt-6.2-sol") });
      factory(hostWarm.pi);
      await hostWarm.emitHook("session_start", { reason: "startup" });
      await new Promise((r) => setTimeout(r, 15));
      await hostWarm.emitHook("session_shutdown", { reason: "new" });

      let separateFetches = 0;
      const otherFactory = createFastModeExtension({
        settings: { getConfigPath: () => configPath },
        isOffline: () => false,
        builtinProvidersLoader: () => builtinProviders(),
        fetchImpl: async () => {
          separateFetches += 1;
          return new Response(
            JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["default", "fast"] }] }),
            { status: 200 },
          );
        },
      });
      const otherHost = createFakeHost({ model: makeModel("gpt-6.2-sol") });
      otherFactory(otherHost.pi);
      await otherHost.emitHook("session_start", { reason: "startup" });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(separateFetches, 1);
      await otherHost.emitHook("session_shutdown", { reason: "quit" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bypasses backoff on /fast commands, reports transient warning honestly, shows slow hint, and self-recovers on model switch", async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "fast-mode-transient-"));
    const configPath = join(dir, "fast-mode.json");
    writeFileSync(configPath, `${JSON.stringify({ version: 1, desired: "ultrafast" }, null, 2)}\n`, { mode: 0o600 });
    try {
      let currentNow = 100_000;
      let fetchCalls = 0;
      let responseMode: "503" | "200" | "slow-200" = "503";

      const host = createFakeHost({ model: makeModel("gpt-6.2-sol") });
      const ext = createFastModeExtension({
        settings: { getConfigPath: () => configPath },
        now: () => currentNow,
        isOffline: () => false,
        builtinProvidersLoader: () => builtinProviders(),
        fetchImpl: (_url, init) => {
          fetchCalls += 1;
          if (responseMode === "503") {
            return Promise.resolve(new Response("upstream unavailable", { status: 503 }));
          }
          if (responseMode === "slow-200") {
            return new Promise<Response>((resolve, reject) => {
              const timer = setTimeout(
                () =>
                  resolve(
                    new Response(
                      JSON.stringify({
                        models: [
                          { slug: "gpt-6.2-sol", service_tiers: ["default", "fast", "ultrafast"] },
                          { slug: "gpt-6.2-astra", service_tiers: ["default", "fast"] },
                        ],
                      }),
                      { status: 200 },
                    ),
                  ),
                3_000,
              );
              init?.signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  reject(init.signal?.reason ?? new Error("aborted"));
                },
                { once: true },
              );
            });
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                models: [
                  { slug: "gpt-6.2-sol", service_tiers: ["default", "fast", "ultrafast"] },
                  { slug: "gpt-6.2-astra", service_tiers: ["default", "fast"] },
                ],
              }),
              { status: 200 },
            ),
          );
        },
      });
      ext(host.pi);

      // Cold startup fails with 503 -> enters 15s backoff.
      await host.emitHook("session_start", { reason: "startup" });
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(fetchCalls, 1);

      // Immediate /fast, /fast status, /fast ultra bypass backoff and report honest transient warning (not unavailable).
      await host.commands.get("fast")!.handler("", host.ctx);
      assert.equal(fetchCalls, 2);
      assert.equal(host.notifications.at(-1)?.level, "warning");
      assert.match(host.notifications.at(-1)!.text, /Couldn't check Fast mode availability/);
      assert.equal(host.notifications.some((n) => /unavailable for this model/i.test(n.text)), false);

      await host.commands.get("fast")!.handler("status", host.ctx);
      assert.equal(fetchCalls, 3);
      assert.equal(host.notifications.at(-1)?.level, "warning");

      await host.commands.get("fast")!.handler("fast", host.ctx);
      assert.equal(fetchCalls, 4);
      assert.equal(host.notifications.at(-1)?.level, "warning");
      // Persisted desired must remain unchanged ("ultrafast") when transient check fails.
      assert.equal((JSON.parse(readFileSync(configPath, "utf8")) as { desired: string }).desired, "ultrafast");

      // /fast off still saves immediately even during outage (0 extra GET).
      await host.commands.get("fast")!.handler("off", host.ctx);
      assert.equal(fetchCalls, 4);
      assert.equal((JSON.parse(readFileSync(configPath, "utf8")) as { desired: string }).desired, "default");

      // Slow interactive /fast (3s) emits Checking hint at 1.5s and opens picker at 3s.
      responseMode = "slow-200";
      const slowCmd = host.commands.get("fast")!.handler("", host.ctx);
      currentNow += 1_500;
      await vi.advanceTimersByTimeAsync(1_500);
      assert.equal(host.notifications.some((n) => /Checking Fast mode availability/.test(n.text)), true);
      currentNow += 1_500;
      await vi.advanceTimersByTimeAsync(1_500);
      await slowCmd;
      assert.equal(host.selectCalls.length, 1);
      assert.equal(host.selectCalls[0]!.items.length, 3);

      // Shut down cleanly and verify zero timers remain.
      await host.emitHook("session_shutdown", { reason: "quit" });
      assert.equal(vi.getTimerCount(), 0);

      // Cold 503 on gpt-6.2-sol followed by same-account switch to gpt-6.2-astra self-recovers after 15s backoff.
      writeFileSync(configPath, `${JSON.stringify({ version: 1, desired: "ultrafast" }, null, 2)}\n`, { mode: 0o600 });
      responseMode = "503";
      fetchCalls = 0;
      const host2 = createFakeHost({ model: makeModel("gpt-6.2-sol") });
      ext(host2.pi);
      await host2.emitHook("session_start", { reason: "startup" });
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(fetchCalls, 1);

      const astra = makeModel("gpt-6.2-astra");
      host2.setModel(astra);
      await host2.emitHook("model_select", { model: astra });
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(fetchCalls, 1); // Still inside backoff.

      responseMode = "200";
      currentNow += 15_000;
      await vi.advanceTimersByTimeAsync(15_000);
      assert.equal(fetchCalls, 2);
      assert.ok(host2.statuses.get(SERVICE_TIER_STATUS_KEY)?.includes("fast"));

      // Verify resize listener and provider cleanup on shutdown.
      const beforeShutdownListeners = process.stdout.listenerCount("resize");
      await host2.emitHook("session_shutdown", { reason: "quit" });
      assert.equal(process.stdout.listenerCount("resize"), Math.max(0, beforeShutdownListeners - 1));
      assert.equal(vi.getTimerCount(), 0);
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("live extension wrapper preserves Pi 1.11 native Provider capability fields and stream references for openai and openai-codex", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fast-mode-wrap-caps-"));
    const configPath = join(dir, "fast-mode.json");
    const builtins = builtinProviders();
    try {
      for (const providerId of ["openai", "openai-codex"] as const) {
        const nativeProvider = builtins.find((p) => p.id === providerId)!;
        assert.ok(nativeProvider);
        const model = makeModel(
          providerId === "openai" ? "gpt-5.4" : "gpt-6.2-sol",
          providerId,
          providerId === "openai" ? "openai-responses" : "openai-codex-responses",
        );
        const host = createFakeHost({ model });
        const ext = createFastModeExtension({
          settings: { getConfigPath: () => configPath },
          isOffline: () => true,
          builtinProvidersLoader: () => builtins,
        });
        ext(host.pi);
        await host.emitHook("session_start", { reason: "startup" });
        const wrapped = host.registeredProviders.get(providerId)!;
        assert.ok(wrapped, `expected live index.ts wrapper to register ${providerId}`);
        assert.equal(wrapped.stream, nativeProvider.stream);
        assert.notEqual(wrapped.streamSimple, nativeProvider.streamSimple);
        assert.deepEqual(
          (wrapped as unknown as { chatApis?: unknown }).chatApis,
          (nativeProvider as unknown as { chatApis?: unknown }).chatApis,
        );
        assert.deepEqual(
          (wrapped as unknown as { imageApis?: unknown }).imageApis,
          (nativeProvider as unknown as { imageApis?: unknown }).imageApis,
        );
        assert.deepEqual(
          (wrapped as unknown as { classifierApis?: unknown }).classifierApis,
          (nativeProvider as unknown as { classifierApis?: unknown }).classifierApis,
        );
        await host.emitHook("session_shutdown", { reason: "quit" });
        assert.equal(host.registeredProviders.has(providerId), false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
