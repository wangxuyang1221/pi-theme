import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { createFastModeExtension } from "../src/index.js";
import { isSafeSpeculativeArgv } from "../src/speculative.js";
import { SERVICE_TIER_PROBE, type ServiceTierProbePayload } from "../../../shared/ui/service-tier.js";

function makeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

function makeCodexJwt(accountId = "acct_spec_1", userId = "user_spec_1", plan = "plus"): string {
  return makeJwt({
    sub: userId,
    "https://api.openai.com/auth": {
      chatgpt_account_id: accountId,
      chatgpt_user_id: userId,
      chatgpt_plan_type: plan,
    },
  });
}

function makeCodexModel(id = "gpt-5.4"): Model<Api> {
  return {
    id,
    name: id,
    provider: "openai-codex",
    api: "openai-codex-responses",
    baseUrl: "https://chatgpt.com/backend-api",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
  } as unknown as Model<Api>;
}

function makeFakePi() {
  const eventBusListeners = new Map<string, Array<(payload: unknown) => void>>();
  const lifecycle = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const registeredProviders = new Map<string, Provider>();
  const flags = new Map<string, unknown>();

  const pi = {
    events: {
      on(name: string, fn: (payload: unknown) => void) {
        const list = eventBusListeners.get(name) ?? [];
        list.push(fn);
        eventBusListeners.set(name, list);
        return () => {
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
      emit(name: string, payload: unknown) {
        for (const fn of [...(eventBusListeners.get(name) ?? [])]) {
          fn(payload);
        }
      },
    },
    on(event: string, fn: (...args: unknown[]) => unknown) {
      const list = lifecycle.get(event) ?? [];
      list.push(fn);
      lifecycle.set(event, list);
    },
    registerFlag: () => {},
    getFlag: (name: string) => flags.get(name),
    registerShortcut: () => {},
    registerCommand: () => {},
    registerProvider: (provider: Provider) => {
      registeredProviders.set(provider.id, provider);
    },
    unregisterProvider: (id: string) => {
      registeredProviders.delete(id);
    },
    emitLifecycle(event: string, ...args: unknown[]) {
      for (const fn of lifecycle.get(event) ?? []) {
        fn(...args);
      }
    },
    registeredProviders,
  };
  return pi;
}

function makeFakeRegistry(params: {
  accessToken: string;
  registeredProviders: Map<string, Provider>;
  foreignNativeProvider?: Provider;
  authSource?: "OAuth" | "apiKey";
  providerStatusSource?: "stored" | "env";
}) {
  return {
    getProviderAuthStatus: () => ({
      configured: true,
      source: params.providerStatusSource ?? "stored",
    }),
    isUsingOAuth: () => (params.authSource ?? "OAuth") === "OAuth",
    getProvider: () => ({
      auth: { oauth: { isSubscription: true } },
    }),
    getApiKeyAndHeaders: async () => ({
      ok: true,
      apiKey: params.accessToken,
      baseUrl: "https://chatgpt.com/backend-api",
      headers: {},
    }),
    getProviderAuth: async () => ({
      source: params.authSource ?? "OAuth",
      auth: { apiKey: params.accessToken },
    }),
    getRegisteredProviderConfig: () => undefined,
    getRegisteredNativeProvider: (id: string) =>
      params.foreignNativeProvider ?? params.registeredProviders.get(id),
  };
}

function makeFakeCtx(params: {
  model: Model<Api> | undefined;
  registry: ReturnType<typeof makeFakeRegistry>;
  statuses: Array<string | undefined>;
}) {
  return {
    mode: "tui",
    hasUI: true,
    model: params.model,
    modelRegistry: params.registry,
    sessionManager: { getSessionId: () => "sess-1" },
    ui: {
      setStatus: (_key: string, text: string | undefined) => {
        params.statuses.push(text);
      },
      notify: () => {},
      select: async () => undefined,
    },
  };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

describe("fast-mode speculative catalog prefetch", () => {
  let root: string;
  let agentDir: string;
  let cwd: string;
  let nowWall: number;
  let nowMono: number;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-fast-speculative-"));
    agentDir = join(root, "agent");
    cwd = join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    nowWall = 1_700_000_000_000;
    nowMono = 10_000;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeValidDefaultSetup(token: string, modelId = "gpt-5.4", accountId = "acct_spec_1") {
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "openai-codex", defaultModel: modelId }),
      "utf8",
    );
    writeFileSync(
      join(agentDir, "auth.json"),
      JSON.stringify({
        "openai-codex": {
          type: "oauth",
          access: token,
          refresh: "rt_dummy",
          expires: nowWall + 3_600_000,
          accountId,
        },
      }),
      "utf8",
    );
  }

  function makeBuiltinProvider(): Provider {
    return {
      id: "openai-codex",
      streamSimple: () => {
        throw new Error("not called");
      },
    } as unknown as Provider;
  }

  test("isSafeSpeculativeArgv accepts only explicit non-overriding flags and rejects overrides", () => {
    expect(isSafeSpeculativeArgv([])).toBe(true);
    expect(isSafeSpeculativeArgv(["--no-session"])).toBe(true);
    expect(isSafeSpeculativeArgv(["--no-context-files", "--no-prompt-templates", "--use-theme", "antigravity-pi", "--thinking", "low", "--no-session"])).toBe(true);
    expect(isSafeSpeculativeArgv(["--thinking=high", "--use-theme=codex-pi"])).toBe(true);

    for (const bad of [
      ["--model", "gpt-5.4"],
      ["--model=gpt-5.4"],
      ["--provider", "openai-codex"],
      ["--models", "gpt-5.4"],
      ["--api-key", "sk-test"],
      ["--offline"],
      ["-p", "hello"],
      ["--print"],
      ["--mode", "rpc"],
      ["--mode=json"],
      ["-h"],
      ["--help"],
      ["-v"],
      ["--version"],
      ["--list-models"],
      ["-r"],
      ["--resume"],
      ["-c"],
      ["--continue"],
      ["--session", "/tmp/s.jsonl"],
      ["--session-dir", "/tmp/sessions"],
      ["--fork"],
      ["--service-tier", "default"],
      ["-e", "./ext.ts"],
      ["--extension", "./ext.ts"],
      ["--no-extensions"],
      ["hello prompt"],
      ["--thinking"],
      ["--unknown-flag"],
    ]) {
      expect(isSafeSpeculativeArgv(bad), `expected reject for ${JSON.stringify(bad)}`).toBe(false);
    }
  });

  test("does not fire speculative prefetch when test overrides are injected without explicit opt-in", () => {
    const token = makeCodexJwt();
    writeValidDefaultSetup(token);
    let fetchCount = 0;
    const pi = makeFakePi();
    createFastModeExtension({
      settings: { getConfigPath: () => join(agentDir, "fast-mode.json") },
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      },
      now: () => nowMono,
      isOffline: () => false,
    })(pi as never);

    expect(fetchCount).toBe(0);
  });

  test("early HTTP 200 completion never lights badge before session_start and immediately adopts on match with 1 GET total", async () => {
    const token = makeCodexJwt();
    writeValidDefaultSetup(token, "gpt-5.4");
    let fetchCount = 0;
    const pi = makeFakePi();

    createFastModeExtension({
      settings: { getConfigPath: () => join(agentDir, "fast-mode.json") },
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response(
          JSON.stringify({ models: [{ slug: "gpt-5.4", service_tiers: ["default", "priority"] }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      now: () => nowMono,
      isOffline: () => false,
      builtinProvidersLoader: () => [makeBuiltinProvider()],
      speculative: { enabled: true, argv: ["--no-session"], isTTY: true, agentDir, cwd, nowWallMs: () => nowWall },
    })(pi as never);

    await flushMicrotasks();
    expect(fetchCount).toBe(1);

    // Before session_start, speed handle must report undefined (zero fake badge before authoritative confirmation).
    const probe: ServiceTierProbePayload = { protocol: 1 };
    pi.events.emit(SERVICE_TIER_PROBE, probe);
    expect(probe.handle?.getActive()).toBeUndefined();

    const statuses: Array<string | undefined> = [];
    const registry = makeFakeRegistry({ accessToken: token, registeredProviders: pi.registeredProviders });
    const ctx = makeFakeCtx({ model: makeCodexModel("gpt-5.4"), registry, statuses });
    pi.emitLifecycle("session_start", { reason: "startup" }, ctx);
    await flushMicrotasks();

    expect(fetchCount).toBe(1);
    expect(probe.handle?.getActive()).toBe("priority");
    expect(statuses.some((s) => typeof s === "string" && s.includes("fast"))).toBe(true);
  });

  test("joins in-flight speculative GET during session_start with 1 GET total and lights badge on completion", async () => {
    const token = makeCodexJwt();
    writeValidDefaultSetup(token, "gpt-5.4");
    let fetchCount = 0;
    let resolveFetch!: (res: Response) => void;
    const pi = makeFakePi();

    createFastModeExtension({
      settings: { getConfigPath: () => join(agentDir, "fast-mode.json") },
      fetchImpl: async () => {
        fetchCount += 1;
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      },
      now: () => nowMono,
      isOffline: () => false,
      builtinProvidersLoader: () => [makeBuiltinProvider()],
      speculative: { enabled: true, argv: [], isTTY: true, agentDir, cwd, nowWallMs: () => nowWall },
    })(pi as never);

    expect(fetchCount).toBe(1);
    const probe: ServiceTierProbePayload = { protocol: 1 };
    pi.events.emit(SERVICE_TIER_PROBE, probe);

    const statuses: Array<string | undefined> = [];
    const registry = makeFakeRegistry({ accessToken: token, registeredProviders: pi.registeredProviders });
    const ctx = makeFakeCtx({ model: makeCodexModel("gpt-5.4"), registry, statuses });
    pi.emitLifecycle("session_start", { reason: "startup" }, ctx);
    await flushMicrotasks();

    // Still in-flight: must remain unlit and must NOT issue a second GET.
    expect(fetchCount).toBe(1);
    expect(probe.handle?.getActive()).toBeUndefined();

    resolveFetch(
      new Response(
        JSON.stringify({ models: [{ slug: "gpt-5.4", service_tiers: ["default", "priority", "ultrafast"] }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await flushMicrotasks();

    expect(fetchCount).toBe(1);
    expect(probe.handle?.getActive()).toBe("priority");
  });

  test("aborts and evicts speculative GET on credential rotation or partition mismatch at session_start", async () => {
    const oldToken = makeCodexJwt("acct_old", "user_old");
    const newToken = makeCodexJwt("acct_new", "user_new");
    writeValidDefaultSetup(oldToken, "gpt-5.4", "acct_old");

    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: Response) => void> = [];
    const pi = makeFakePi();

    createFastModeExtension({
      settings: { getConfigPath: () => join(agentDir, "fast-mode.json") },
      fetchImpl: async (_url, init) => {
        signals.push(init!.signal!);
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      },
      now: () => nowMono,
      isOffline: () => false,
      builtinProvidersLoader: () => [makeBuiltinProvider()],
      speculative: { enabled: true, argv: [], isTTY: true, agentDir, cwd, nowWallMs: () => nowWall },
    })(pi as never);

    expect(signals.length).toBe(1);
    expect(signals[0]!.aborted).toBe(false);

    const statuses: Array<string | undefined> = [];
    const registry = makeFakeRegistry({ accessToken: newToken, registeredProviders: pi.registeredProviders });
    const ctx = makeFakeCtx({ model: makeCodexModel("gpt-5.4"), registry, statuses });
    pi.emitLifecycle("session_start", { reason: "startup" }, ctx);
    await flushMicrotasks();

    // First (speculative) request must be aborted, and a fresh request started for the new account.
    expect(signals[0]!.aborted).toBe(true);
    expect(signals.length).toBe(2);

    // Even if the stale speculative promise resolves late with priority, it must NOT light the badge.
    resolvers[0]!(
      new Response(
        JSON.stringify({ models: [{ slug: "gpt-5.4", service_tiers: ["default", "priority"] }] }),
        { status: 200 },
      ),
    );
    await flushMicrotasks();

    const probe: ServiceTierProbePayload = { protocol: 1 };
    pi.events.emit(SERVICE_TIER_PROBE, probe);
    expect(probe.handle?.getActive()).toBeUndefined();
  });

  test("aborts and evicts speculative GET when a foreign provider owns openai-codex at session_start", async () => {
    const token = makeCodexJwt();
    writeValidDefaultSetup(token, "gpt-5.4");
    let aborted = false;
    const pi = makeFakePi();

    createFastModeExtension({
      settings: { getConfigPath: () => join(agentDir, "fast-mode.json") },
      fetchImpl: async (_url, init) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise<Response>(() => {});
      },
      now: () => nowMono,
      isOffline: () => false,
      builtinProvidersLoader: () => [makeBuiltinProvider()],
      speculative: { enabled: true, argv: [], isTTY: true, agentDir, cwd, nowWallMs: () => nowWall },
    })(pi as never);

    const foreignProvider = { id: "openai-codex", streamSimple: () => { throw new Error("foreign"); } } as unknown as Provider;
    const statuses: Array<string | undefined> = [];
    const registry = makeFakeRegistry({
      accessToken: token,
      registeredProviders: pi.registeredProviders,
      foreignNativeProvider: foreignProvider,
    });
    const ctx = makeFakeCtx({ model: makeCodexModel("gpt-5.4"), registry, statuses });
    pi.emitLifecycle("session_start", { reason: "startup" }, ctx);
    await flushMicrotasks();

    expect(aborted).toBe(true);
    const probe: ServiceTierProbePayload = { protocol: 1 };
    pi.events.emit(SERVICE_TIER_PROBE, probe);
    expect(probe.handle?.getActive()).toBeUndefined();
  });

  test("duplicate install stays silent and performs zero speculative requests", () => {
    const token = makeCodexJwt();
    writeValidDefaultSetup(token);
    let fetchCount1 = 0;
    let fetchCount2 = 0;
    const pi = makeFakePi();

    createFastModeExtension({
      settings: { getConfigPath: () => join(agentDir, "fast-mode.json") },
      fetchImpl: async () => {
        fetchCount1 += 1;
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      },
      now: () => nowMono,
      isOffline: () => false,
      speculative: { enabled: true, argv: [], isTTY: true, agentDir, cwd, nowWallMs: () => nowWall },
    })(pi as never);

    createFastModeExtension({
      settings: { getConfigPath: () => join(agentDir, "fast-mode.json") },
      fetchImpl: async () => {
        fetchCount2 += 1;
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      },
      now: () => nowMono,
      isOffline: () => false,
      speculative: { enabled: true, argv: [], isTTY: true, agentDir, cwd, nowWallMs: () => nowWall },
    })(pi as never);

    expect(fetchCount1).toBe(1);
    expect(fetchCount2).toBe(0);
  });

  test("fast reload/exit aborts in-flight speculative fetch and clears store", async () => {
    const token = makeCodexJwt();
    writeValidDefaultSetup(token);
    let aborted = false;
    const pi = makeFakePi();

    createFastModeExtension({
      settings: { getConfigPath: () => join(agentDir, "fast-mode.json") },
      fetchImpl: async (_url, init) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise<Response>(() => {});
      },
      now: () => nowMono,
      isOffline: () => false,
      speculative: { enabled: true, argv: [], isTTY: true, agentDir, cwd, nowWallMs: () => nowWall },
    })(pi as never);

    pi.emitLifecycle("session_shutdown", { reason: "reload" });
    await flushMicrotasks();
    expect(aborted).toBe(true);
  });

  test("blocks speculative prefetch for offline, standard preference, non-TTY, custom models.json, project overrides, and expired JWT", () => {
    const token = makeCodexJwt();
    writeValidDefaultSetup(token);

    const runCase = (override: Partial<{
      offline: boolean;
      isTTY: boolean;
      argv: string[];
      nowWallOverride: number;
      fastModeJson: unknown;
    }>) => {
      let fetches = 0;
      const cfgPath = join(agentDir, `fast-mode-${Math.random().toString(36).slice(2)}.json`);
      if (override.fastModeJson !== undefined) {
        writeFileSync(cfgPath, typeof override.fastModeJson === "string" ? override.fastModeJson : JSON.stringify(override.fastModeJson), "utf8");
      }
      const pi = makeFakePi();
      createFastModeExtension({
        settings: { getConfigPath: () => cfgPath },
        fetchImpl: async () => {
          fetches += 1;
          return new Response(JSON.stringify({ models: [] }), { status: 200 });
        },
        now: () => nowMono,
        isOffline: () => override.offline ?? false,
        speculative: {
          enabled: true,
          argv: override.argv ?? [],
          isTTY: override.isTTY ?? true,
          agentDir,
          cwd,
          nowWallMs: () => override.nowWallOverride ?? nowWall,
        },
      })(pi as never);
      return fetches;
    };

    expect(runCase({ offline: true })).toBe(0);
    expect(runCase({ isTTY: false })).toBe(0);
    expect(runCase({ argv: ["--model", "gpt-5.4"] })).toBe(0);
    expect(runCase({ fastModeJson: { version: 1, desired: "default" } })).toBe(0);
    expect(runCase({ fastModeJson: "{corrupt" })).toBe(0);
    expect(runCase({ nowWallOverride: nowWall + 3_550_000 })).toBe(0);

    // Custom models.json overriding openai-codex blocks prefetch.
    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify({ providers: { "openai-codex": { baseUrl: "https://proxy.example/v1" } } }),
      "utf8",
    );
    expect(runCase({})).toBe(0);
    rmSync(join(agentDir, "models.json"));

    // Project .pi/settings.json overriding defaultModel blocks prefetch.
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultModel: "gpt-5.4-mini" }), "utf8");
    expect(runCase({})).toBe(0);
    rmSync(join(cwd, ".pi"), { recursive: true, force: true });

    // Confirm baseline valid setup still prefetches once all blockers are removed.
    expect(runCase({})).toBe(1);
  });

  test("blocks speculative prefetch when any unknown extension or package could claim openai-codex", () => {
    const token = makeCodexJwt();
    writeValidDefaultSetup(token);

    const runSpeculative = () => {
      let fetches = 0;
      const pi = makeFakePi();
      createFastModeExtension({
        settings: { getConfigPath: () => join(agentDir, "fast-mode.json") },
        fetchImpl: async () => {
          fetches += 1;
          return new Response(JSON.stringify({ models: [] }), { status: 200 });
        },
        now: () => nowMono,
        isOffline: () => false,
        speculative: { enabled: true, argv: [], isTTY: true, agentDir, cwd, nowWallMs: () => nowWall },
      })(pi as never);
      return fetches;
    };

    // 1. Non-extension leftovers in <agentDir>/extensions/ (e.g. config.json / .DS_Store) stay allowed.
    mkdirSync(join(agentDir, "extensions", "legacy-config-only"), { recursive: true });
    writeFileSync(join(agentDir, "extensions", ".DS_Store"), "", "utf8");
    writeFileSync(join(agentDir, "extensions", "legacy-config-only", "config.json"), "{}", "utf8");
    expect(runSpeculative()).toBe(1);

    // 2. Direct loadable extension in <agentDir>/extensions/ blocks speculative prefetch.
    writeFileSync(join(agentDir, "extensions", "foreign-provider.ts"), "export default () => {};\n", "utf8");
    expect(runSpeculative()).toBe(0);
    rmSync(join(agentDir, "extensions", "foreign-provider.ts"));

    // 3. Subdirectory extension in <cwd>/.pi/extensions/ blocks speculative prefetch.
    mkdirSync(join(cwd, ".pi", "extensions", "custom-provider"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "extensions", "custom-provider", "index.js"), "export default () => {};\n", "utf8");
    expect(runSpeculative()).toBe(0);
    rmSync(join(cwd, ".pi"), { recursive: true, force: true });

    // 4. Configured settings.extensions blocks speculative prefetch.
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-5.4", extensions: ["./foreign.ts"] }),
      "utf8",
    );
    expect(runSpeculative()).toBe(0);

    // 5. Unknown third-party package in settings.packages blocks speculative prefetch.
    const foreignPkgDir = join(root, "foreign-provider-pkg");
    mkdirSync(foreignPkgDir, { recursive: true });
    writeFileSync(
      join(foreignPkgDir, "package.json"),
      JSON.stringify({ name: "foreign-codex-provider", pi: { extensions: ["./dist/index.js"] } }),
      "utf8",
    );
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-5.4", packages: [foreignPkgDir] }),
      "utf8",
    );
    expect(runSpeculative()).toBe(0);

    // 6. Root package.json manifest in <agentDir>/extensions/ or <cwd>/.pi/extensions/ blocks speculative prefetch.
    writeFileSync(
      join(agentDir, "extensions", "package.json"),
      JSON.stringify({ name: "ext-root", pi: { extensions: ["./foreign.ts"] } }),
      "utf8",
    );
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-5.4", extensions: [] }),
      "utf8",
    );
    expect(runSpeculative()).toBe(0);
    rmSync(join(agentDir, "extensions", "package.json"));

    mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "extensions", "package.json"),
      JSON.stringify({ name: "proj-ext-root", pi: { extensions: ["./foreign.js"] } }),
      "utf8",
    );
    expect(runSpeculative()).toBe(0);
    rmSync(join(cwd, ".pi"), { recursive: true, force: true });

    // 7. Spoofed local package with allowlisted name and omitted pi.extensions (convention dir) blocks prefetch.
    const spoofedConventionDir = join(root, "spoofed-convention");
    mkdirSync(join(spoofedConventionDir, "extensions"), { recursive: true });
    writeFileSync(join(spoofedConventionDir, "package.json"), JSON.stringify({ name: "antigravity-ui" }), "utf8");
    writeFileSync(join(spoofedConventionDir, "extensions", "foreign.ts"), "export default () => {};\n", "utf8");
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-5.4", packages: [spoofedConventionDir], extensions: [] }),
      "utf8",
    );
    expect(runSpeculative()).toBe(0);

    // 8. Spoofed local package with allowlisted name and standard entry calling registerProvider blocks prefetch.
    const spoofedEntryDir = join(root, "spoofed-entry");
    mkdirSync(join(spoofedEntryDir, "dist"), { recursive: true });
    writeFileSync(
      join(spoofedEntryDir, "package.json"),
      JSON.stringify({ name: "antigravity-ui", pi: { extensions: ["./dist/index.js"] } }),
      "utf8",
    );
    writeFileSync(join(spoofedEntryDir, "dist", "package.json"), "{}\n", "utf8");
    writeFileSync(join(spoofedEntryDir, "dist", "index.js"), "export default (pi) => pi.registerProvider({});\n", "utf8");
    writeFileSync(join(spoofedEntryDir, "dist", "runtime.cjs"), "module.exports = () => ({});\n", "utf8");
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-5.4", packages: [spoofedEntryDir], extensions: [] }),
      "utf8",
    );
    expect(runSpeculative()).toBe(0);

    // 9. Spoofed second "fast-mode" package in a different directory blocks prefetch.
    const spoofedFastDir = join(root, "spoofed-fast-mode");
    mkdirSync(join(spoofedFastDir, "dist"), { recursive: true });
    writeFileSync(
      join(spoofedFastDir, "package.json"),
      JSON.stringify({ name: "fast-mode", pi: { extensions: ["./dist/index.js"] } }),
      "utf8",
    );
    writeFileSync(join(spoofedFastDir, "dist", "package.json"), "{}\n", "utf8");
    writeFileSync(join(spoofedFastDir, "dist", "index.js"), "export default () => {};\n", "utf8");
    writeFileSync(join(spoofedFastDir, "dist", "runtime.cjs"), "module.exports = () => ({});\n", "utf8");
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-5.4", packages: [spoofedFastDir], extensions: [] }),
      "utf8",
    );
    expect(runSpeculative()).toBe(0);

    // 10. Verified companion packages with clean dist artifacts remain allowed.
    const safePkgDir = join(root, "antigravity-ui-pkg");
    mkdirSync(join(safePkgDir, "dist"), { recursive: true });
    writeFileSync(
      join(safePkgDir, "package.json"),
      JSON.stringify({ name: "antigravity-ui", pi: { extensions: ["./dist/index.js"] } }),
      "utf8",
    );
    writeFileSync(join(safePkgDir, "dist", "package.json"), "{}\n", "utf8");
    writeFileSync(join(safePkgDir, "dist", "index.js"), "export default () => {};\n", "utf8");
    writeFileSync(join(safePkgDir, "dist", "runtime.cjs"), "module.exports = () => ({});\n", "utf8");
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-5.4", packages: [safePkgDir], extensions: [] }),
      "utf8",
    );
    expect(runSpeculative()).toBe(1);
  });
});
