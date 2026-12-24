import assert from "node:assert/strict";
import type { Api, Model } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { describe, test, vi } from "vitest";
import { withEnv } from "../../../test-support/env.js";
import {
  CATALOG_FETCH_TIMEOUT_MS,
  CATALOG_FRESH_MS,
  CATALOG_GRACE_CUTOFF_MS,
  CATALOG_STORE_MAX_PARTITIONS,
  CODEX_MODELS_URL,
  CatalogManager,
  CatalogSnapshotStore,
  DIRECT_MODELS_URL,
  FOREGROUND_COLD_WAIT_MS,
  MAX_UNATTENDED_COLD_RETRIES,
  decodeCodexCatalog,
  decodeDirectCatalog,
  normalizeOfficialBaseUrl,
} from "../src/catalog.js";

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    api: "openai-codex-responses",
    provider: "openai-codex",
    baseUrl: "https://chatgpt.com/backend-api",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 272_000,
    maxTokens: 128_000,
    ...overrides,
  } as Model<Api>;
}

interface FakeRegistryConfig {
  authResult?: { ok: true; apiKey?: string; headers?: Record<string, string>; baseUrl?: string } | { ok: false; error: string };
  providerAuth?: { auth: { apiKey?: string; headers?: Record<string, string>; baseUrl?: string }; source?: string };
  credential?: Record<string, unknown>;
  source?: string;
  hasRuntimeOverride?: boolean;
  onAuthCall?: () => void;
}

function makeFakeRegistry(cfg: FakeRegistryConfig): ModelRegistry {
  const isOAuth = cfg.credential?.type === "oauth";
  const configured = Boolean(cfg.credential);
  const source = cfg.hasRuntimeOverride ? "runtime" : (cfg.source ?? "none");
  return {
    authStorage: {
      get: () => cfg.credential,
      getCredentialSource: () => cfg.source,
      hasRuntimeOverride: () => Boolean(cfg.hasRuntimeOverride),
    },
    getProviderAuthStatus: () => ({
      configured,
      source,
    }),
    isUsingOAuth: () => isOAuth && source === "stored",
    getProvider: (id: string) => (
      id === "openai-codex" || id === "openai"
        ? { id, auth: { oauth: { isSubscription: true } } }
        : undefined
    ),
    getProviderAuth: async () => {
      if (cfg.providerAuth !== undefined) return cfg.providerAuth;
      if (cfg.authResult?.ok && isOAuth && source === "stored") {
        return {
          auth: { apiKey: cfg.authResult.apiKey, headers: cfg.authResult.headers, baseUrl: cfg.authResult.baseUrl },
          source: "OAuth",
        };
      }
      return undefined;
    },
    getApiKeyAndHeaders: async () => {
      cfg.onAuthCall?.();
      return cfg.authResult ?? { ok: false, error: "no auth" };
    },
    getRegisteredProviderConfig: () => undefined,
    getRegisteredNativeProvider: () => undefined,
  } as unknown as ModelRegistry;
}

describe("official URL and subscription route verification", () => {
  test("strictly accepts only official ChatGPT and OpenAI base URLs", () => {
    assert.equal(normalizeOfficialBaseUrl("openai-codex", "https://chatgpt.com/backend-api"), "https://chatgpt.com/backend-api");
    assert.equal(normalizeOfficialBaseUrl("openai-codex", "https://chatgpt.com/backend-api/"), "https://chatgpt.com/backend-api");
    assert.equal(normalizeOfficialBaseUrl("openai-codex", "https://chatgpt.com:443/backend-api/codex"), "https://chatgpt.com/backend-api");
    assert.equal(normalizeOfficialBaseUrl("openai-codex", "http://chatgpt.com/backend-api"), undefined);
    assert.equal(normalizeOfficialBaseUrl("openai-codex", "https://chatgpt.com:8443/backend-api"), undefined);
    const withUserInfo = new URL("https://chatgpt.com/backend-api");
    withUserInfo.username = "alice";
    assert.equal(normalizeOfficialBaseUrl("openai-codex", withUserInfo.toString()), undefined);
    assert.equal(normalizeOfficialBaseUrl("openai-codex", "https://chatgpt.com/backend-api?x=1"), undefined);
    assert.equal(normalizeOfficialBaseUrl("openai-codex", "https://proxy.example.com/backend-api"), undefined);

    assert.equal(normalizeOfficialBaseUrl("openai", "https://api.openai.com/v1"), "https://api.openai.com/v1");
    assert.equal(normalizeOfficialBaseUrl("openai", "https://api.openai.com/v1/"), "https://api.openai.com/v1");
    assert.equal(normalizeOfficialBaseUrl("openai", "https://api.openai.com/v1/responses"), undefined);
    assert.equal(normalizeOfficialBaseUrl("openai", "https://relay.example.com/v1"), undefined);
  });

  test("verifies stored openai-codex OAuth route and produces secret-free HMAC partition key", async () => {
    const accountId = "acct_sub_pro200";
    const accessToken = makeFakeJwt({
      "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_user_id: "usr_1" },
    });
    const registry = makeFakeRegistry({
      source: "stored",
      credential: { type: "oauth", access: accessToken, accountId },
      authResult: { ok: true, apiKey: accessToken },
    });

    const manager = new CatalogManager({ isOffline: () => false });
    const route = await manager.resolveRoute(makeModel(), registry);
    assert.ok(route);
    assert.equal(route.kind, "codex-oauth");
    assert.equal(route.accountId, accountId);
    assert.equal(route.partitionKey.includes(accountId), false);
    assert.equal(route.partitionKey.includes(accessToken), false);
    manager.dispose();
  });

  test("rejects runtime overrides, env API keys, custom proxies, pi-virtual, and conflicting auth/routing headers", async () => {
    const accountId = "acct_sub_1";
    const accessToken = makeFakeJwt({
      "https://api.openai.com/auth": { chatgpt_account_id: accountId },
    });
    const manager = new CatalogManager({ isOffline: () => false });

    const runtimeOverride = makeFakeRegistry({
      source: "stored",
      hasRuntimeOverride: true,
      credential: { type: "oauth", access: accessToken, accountId },
      authResult: { ok: true, apiKey: accessToken },
    });
    assert.equal(await manager.resolveRoute(makeModel(), runtimeOverride), undefined);

    const envSource = makeFakeRegistry({
      source: "env",
      credential: { type: "oauth", access: accessToken, accountId },
      authResult: { ok: true, apiKey: accessToken },
    });
    assert.equal(await manager.resolveRoute(makeModel(), envSource), undefined);

    const validRegistry = makeFakeRegistry({
      source: "stored",
      credential: { type: "oauth", access: accessToken, accountId },
      authResult: { ok: true, apiKey: accessToken },
    });
    assert.equal(
      await manager.resolveRoute(makeModel({ baseUrl: "https://my-proxy.internal/backend-api" }), validRegistry),
      undefined,
    );
    assert.equal(
      await manager.resolveRoute(makeModel({ provider: "pi-virtual" }), validRegistry),
      undefined,
    );
    assert.equal(
      await manager.resolveRoute(makeModel(), validRegistry, {
        runtimeHeaders: { Authorization: "Bearer different-token" },
      }),
      undefined,
    );
    assert.equal(
      await manager.resolveRoute(makeModel(), validRegistry, {
        runtimeHeaders: { "X-Forwarded-Host": "evil.example.com" },
      }),
      undefined,
    );

    const directApiKey = makeFakeRegistry({
      source: "stored",
      credential: { type: "api_key", key: "synthetic-key-value" },
      authResult: { ok: true, apiKey: "synthetic-key-value" },
    });
    assert.equal(
      await manager.resolveRoute(
        makeModel({ provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" }),
        directApiKey,
      ),
      undefined,
    );

    // Concurrent auth.json switch from OAuth to API key: stale isUsingOAuth()=true, but live getProviderAuth() reports non-OAuth.
    const swappedToApiKey = makeFakeRegistry({
      source: "stored",
      credential: { type: "oauth", access: "old-oauth-tok" },
      authResult: { ok: true, apiKey: "new-api-key-value" },
      providerAuth: { auth: { apiKey: "new-api-key-value" }, source: "OPENAI_API_KEY" },
    });
    assert.equal(
      await manager.resolveRoute(
        makeModel({ provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" }),
        swappedToApiKey,
      ),
      undefined,
    );

    // Direct OAuth picks up OPENAI_ORG_ID / OPENAI_PROJECT_ID and bypasses on conflicting OPENAI_CUSTOM_HEADERS auth override.
    const directToken = makeFakeJwt({
      iss: "https://auth.openai.com",
      sub: "sub_env_test",
      client_id: "app_pi",
      aud: "https://api.openai.com/v1",
      scope: "openid chatgpt.tokens.use.direct",
    });
    const directRegistry = makeFakeRegistry({
      source: "stored",
      credential: { type: "oauth", access: directToken },
      authResult: { ok: true, apiKey: directToken },
    });
    const directModel = makeModel({ provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" });

    const prevOrg = process.env.OPENAI_ORG_ID;
    const prevProj = process.env.OPENAI_PROJECT_ID;
    const prevCustom = process.env.OPENAI_CUSTOM_HEADERS;
    try {
      process.env.OPENAI_ORG_ID = "org_from_env";
      process.env.OPENAI_PROJECT_ID = "proj_from_env";
      delete process.env.OPENAI_CUSTOM_HEADERS;
      const routeEnv = await manager.resolveRoute(directModel, directRegistry);
      assert.ok(routeEnv);
      assert.equal(routeEnv.forwardHeaders["OpenAI-Organization"], "org_from_env");
      assert.equal(routeEnv.forwardHeaders["OpenAI-Project"], "proj_from_env");

      process.env.OPENAI_PROJECT_ID = "proj_other";
      const routeOtherProj = await manager.resolveRoute(directModel, directRegistry);
      assert.ok(routeOtherProj);
      assert.notEqual(routeOtherProj.partitionKey, routeEnv.partitionKey);

      process.env.OPENAI_CUSTOM_HEADERS = "Authorization: Bearer hijacked-token";
      assert.equal(await manager.resolveRoute(directModel, directRegistry), undefined);

      // B3: explicit empty OpenAI-Project overrides OPENAI_PROJECT_ID env fallback; Authorization: null bypasses.
      delete process.env.OPENAI_CUSTOM_HEADERS;
      process.env.OPENAI_PROJECT_ID = "proj-outer";
      const routeEmptyProj = await manager.resolveRoute(directModel, directRegistry, {
        runtimeHeaders: { "OpenAI-Project": "" },
      });
      assert.ok(routeEmptyProj);
      assert.equal(routeEmptyProj.forwardHeaders["OpenAI-Project"], "");
      assert.equal(
        await manager.resolveRoute(directModel, directRegistry, {
          runtimeHeaders: { Authorization: null },
        }),
        undefined,
      );

      // B4: getProviderAuth rejection (e.g. OAuth refresh failed) returns undefined cleanly without throwing.
      const failingAuthRegistry = {
        ...directRegistry,
        getProviderAuth: async () => {
          throw new Error("OAuth refresh failed for openai-codex");
        },
      } as unknown as ModelRegistry;
      assert.equal(await manager.resolveRoute(directModel, failingAuthRegistry), undefined);
    } finally {
      if (prevOrg === undefined) delete process.env.OPENAI_ORG_ID;
      else process.env.OPENAI_ORG_ID = prevOrg;
      if (prevProj === undefined) delete process.env.OPENAI_PROJECT_ID;
      else process.env.OPENAI_PROJECT_ID = prevProj;
      if (prevCustom === undefined) delete process.env.OPENAI_CUSTOM_HEADERS;
      else process.env.OPENAI_CUSTOM_HEADERS = prevCustom;
    }

    manager.dispose();
  });

  test("short-circuits before touching getApiKeyAndHeaders when PI_OFFLINE=1", async () => {
    let authCalls = 0;
    const registry = makeFakeRegistry({
      source: "stored",
      credential: { type: "oauth", access: "tok" },
      authResult: { ok: true, apiKey: "tok" },
      onAuthCall: () => {
        authCalls += 1;
      },
    });

    await withEnv({ PI_OFFLINE: "1" }, async () => {
      const manager = new CatalogManager();
      const route = await manager.resolveRoute(makeModel(), registry);
      assert.equal(route, undefined);
      assert.equal(authCalls, 0);
      manager.dispose();
    });
  });

  test("builtinProviders includes openai-codex and excludes google-ai-ultra from ChatGPT subscription routing", async () => {
    const providerIds = builtinProviders().map((provider) => provider.id);
    assert.equal(providerIds.includes("openai-codex"), true);
    assert.equal(providerIds.includes("google-ai-ultra"), false);

    const accessToken = makeFakeJwt({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_sub_ultra" },
    });
    const registry = makeFakeRegistry({
      source: "stored",
      credential: { type: "oauth", access: accessToken, accountId: "acct_sub_ultra" },
      authResult: { ok: true, apiKey: accessToken },
    });
    const manager = new CatalogManager({ isOffline: () => false });
    const route = await manager.resolveRoute(
      makeModel({
        provider: "google-ai-ultra",
        api: "google-generative-ai",
        baseUrl: "https://generativelanguage.googleapis.com",
      }),
      registry,
    );
    assert.equal(route, undefined);
    manager.dispose();
  });
});

describe("versioned Codex and Direct catalog decoders", () => {
  test("decodes Codex 0.177.3 service_tiers (string and object entries), fast->priority normalization, empty array override, and duplicate conflict", () => {
    const decoded = decodeCodexCatalog({
      models: [
        { slug: "gpt-6.3-astra", service_tiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }] },
        { slug: "gpt-6.2-sol", service_tiers: ["default", "fast", "ultrafast", "experimental_x"] },
        { slug: "gpt-6.2-astra", service_tiers: ["priority"] },
        { slug: "gpt-explicit-none", service_tiers: [], additional_speed_tiers: ["fast"] },
        { slug: "gpt-legacy", additional_speed_tiers: ["fast"] },
        { slug: "gpt-dup", service_tiers: ["fast"] },
        { slug: "gpt-dup", service_tiers: ["ultrafast"] },
      ],
    });
    assert.ok(decoded);
    assert.deepEqual(decoded.models.get("gpt-6.3-astra"), ["default", "priority"]);
    assert.deepEqual(decoded.models.get("gpt-6.2-sol"), ["default", "priority", "ultrafast"]);
    assert.deepEqual(decoded.models.get("gpt-6.2-astra"), ["default", "priority"]);
    assert.deepEqual(decoded.models.get("gpt-explicit-none"), ["default"]);
    assert.deepEqual(decoded.models.get("gpt-legacy"), ["default", "priority"]);
    assert.deepEqual(decoded.models.get("gpt-dup"), ["default"]);
  });

  test("decodes Direct OAuth /v1/models conservatively without guessing from model slug", () => {
    const decoded = decodeDirectCatalog({
      data: [
        { id: "gpt-6.2-sol" },
        { id: "gpt-6.2-explicit", service_tiers: ["fast", "ultrafast"] },
      ],
    });
    assert.ok(decoded);
    assert.deepEqual(decoded.models.get("gpt-6.2-sol"), ["default"]);
    assert.deepEqual(decoded.models.get("gpt-6.2-explicit"), ["default", "priority", "ultrafast"]);
  });
});

describe("CatalogManager TTL, grace cutoff, backoff, single-flight, and 401/403 eviction", () => {
  test("serves fresh for 15m, weak-network grace until 20m cutoff, and evicts at 20m", async () => {
    vi.useFakeTimers();
    try {
      let currentNow = 10_000;
      let fetchCalls = 0;
      let failNext = false;
      const updates: number[] = [];

      const accessToken = makeFakeJwt({
        "https://api.openai.com/auth": { chatgpt_account_id: "acct_grace", chatgpt_user_id: "u1" },
      });
      const registry = makeFakeRegistry({
        source: "stored",
        credential: { type: "oauth", access: accessToken, accountId: "acct_grace" },
        authResult: { ok: true, apiKey: accessToken },
      });

      const manager = new CatalogManager({
        now: () => currentNow,
        isOffline: () => false,
        onUpdate: () => updates.push(currentNow),
        fetchImpl: async (url) => {
          fetchCalls += 1;
          assert.equal(String(url), CODEX_MODELS_URL);
          if (failNext) {
            return new Response("upstream down", { status: 503 });
          }
          return new Response(
            JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["fast", "ultrafast"] }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });

      const route = (await manager.resolveRoute(makeModel(), registry))!;

      // Single-flight coalescing on cold fetch
      const [r1, r2] = await Promise.all([
        manager.ensureCatalog(route, { force: true, wait: true }),
        manager.ensureCatalog(route, { force: true, wait: true }),
      ]);
      assert.equal(fetchCalls, 1);
      assert.deepEqual(r1, ["default", "priority", "ultrafast"]);
      assert.deepEqual(r2, ["default", "priority", "ultrafast"]);

      // 14m59s: still fresh, no extra fetch
      currentNow = 10_000 + CATALOG_FRESH_MS - 1_000;
      await manager.ensureCatalog(route, { wait: true });
      assert.equal(fetchCalls, 1);
      assert.deepEqual(manager.getConfirmedTiers(route.partitionKey, "gpt-6.2-sol"), ["default", "priority", "ultrafast"]);

      // 15m00s: stale -> refresh fails -> keeps grace snapshot & enters 15s backoff
      failNext = true;
      currentNow = 10_000 + CATALOG_FRESH_MS;
      await manager.ensureCatalog(route, { wait: true });
      assert.equal(fetchCalls, 2);
      assert.deepEqual(manager.getConfirmedTiers(route.partitionKey, "gpt-6.2-sol"), ["default", "priority", "ultrafast"]);

      // Within 15s backoff window: non-forced refresh is skipped
      currentNow += 5_000;
      await manager.ensureCatalog(route, { wait: true });
      assert.equal(fetchCalls, 2);

      // 19m59s: still inside grace window
      currentNow = 10_000 + CATALOG_GRACE_CUTOFF_MS - 1_000;
      assert.deepEqual(manager.getConfirmedTiers(route.partitionKey, "gpt-6.2-sol"), ["default", "priority", "ultrafast"]);

      // 20m00s: cutoff reached -> snapshot immediately hidden & cutoff timer notifies UI
      currentNow = 10_000 + CATALOG_GRACE_CUTOFF_MS;
      vi.advanceTimersByTime(CATALOG_GRACE_CUTOFF_MS);
      assert.deepEqual(manager.getConfirmedTiers(route.partitionKey, "gpt-6.2-sol"), ["default"]);
      assert.ok(updates.length >= 2);
      manager.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  test("evicts cached snapshot immediately on 401/403 and limits verifyDefaultEcho to once per 15m window", async () => {
    let currentNow = 50_000;
    let fetchCalls = 0;
    let status = 200;

    const accessToken = makeFakeJwt({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_evict", chatgpt_user_id: "u2" },
    });
    const registry = makeFakeRegistry({
      source: "stored",
      credential: { type: "oauth", access: accessToken, accountId: "acct_evict" },
      authResult: { ok: true, apiKey: accessToken },
    });

    const manager = new CatalogManager({
      now: () => currentNow,
      isOffline: () => false,
      fetchImpl: async () => {
        fetchCalls += 1;
        if (status !== 200) {
          return new Response("unauthorized", { status });
        }
        return new Response(
          JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["fast"] }] }),
          { status: 200 },
        );
      },
    });
    const route = (await manager.resolveRoute(makeModel(), registry))!;

    await manager.ensureCatalog(route, { force: true, wait: true });
    assert.equal(fetchCalls, 1);

    // verifyDefaultEcho runs at most once per 15m fresh window
    manager.verifyDefaultEcho(route);
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fetchCalls, 2);
    manager.verifyDefaultEcho(route);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fetchCalls, 2);

    // 403 must immediately evict cached capabilities
    status = 403;
    currentNow += CATALOG_FRESH_MS;
    await manager.ensureCatalog(route, { force: true, wait: true });
    assert.equal(fetchCalls, 3);
    assert.deepEqual(manager.getConfirmedTiers(route.partitionKey, "gpt-6.2-sol"), ["default"]);

    // 302 redirect and 404 must also immediately evict cached capabilities (no weak-network grace)
    status = 200;
    await manager.ensureCatalog(route, { force: true, wait: true });
    assert.deepEqual(manager.getConfirmedTiers(route.partitionKey, "gpt-6.2-sol"), ["default", "priority"]);

    status = 302;
    await manager.ensureCatalog(route, { force: true, wait: true });
    assert.deepEqual(manager.getConfirmedTiers(route.partitionKey, "gpt-6.2-sol"), ["default"]);

    status = 200;
    await manager.ensureCatalog(route, { force: true, wait: true });
    assert.deepEqual(manager.getConfirmedTiers(route.partitionKey, "gpt-6.2-sol"), ["default", "priority"]);

    status = 404;
    await manager.ensureCatalog(route, { force: true, wait: true });
    assert.deepEqual(manager.getConfirmedTiers(route.partitionKey, "gpt-6.2-sol"), ["default"]);
    manager.dispose();
  });

  test("proactively refreshes at 15m while idle and schedules backoff retry during weak-network grace", async () => {
    vi.useFakeTimers();
    try {
      let currentNow = 1_000;
      let fetchCalls = 0;
      let status = 200;
      const accessToken = makeFakeJwt({
        "https://api.openai.com/auth": { chatgpt_account_id: "acct_proactive", chatgpt_user_id: "u3" },
      });
      const registry = makeFakeRegistry({
        source: "stored",
        credential: { type: "oauth", access: accessToken, accountId: "acct_proactive" },
        authResult: { ok: true, apiKey: accessToken },
      });
      const manager = new CatalogManager({
        now: () => currentNow,
        isOffline: () => false,
        validateRouteForRefresh: async (r) => {
          // Simulate async route re-verification like production index.ts
          await Promise.resolve();
          return r;
        },
        fetchImpl: async () => {
          fetchCalls += 1;
          if (status !== 200) return new Response("busy", { status });
          return new Response(
            JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["fast"] }] }),
            { status: 200 },
          );
        },
      });
      const route = (await manager.resolveRoute(makeModel(), registry))!;
      await manager.ensureCatalog(route, { force: true, wait: true });
      assert.equal(fetchCalls, 1);

      // Advance to 15m: proactive background refresh fires automatically and fails with 503
      status = 503;
      currentNow += CATALOG_FRESH_MS;
      await vi.advanceTimersByTimeAsync(CATALOG_FRESH_MS);
      assert.equal(fetchCalls, 2);
      assert.equal(manager.hasUsableSnapshot(route.partitionKey), true);

      // Advance 15s: scheduled backoff retry fires automatically and recovers with 200
      status = 200;
      currentNow += 15_000;
      await vi.advanceTimersByTimeAsync(15_000);
      assert.equal(fetchCalls, 3);
      assert.equal(manager.isFresh(route.partitionKey), true);

      // S4: switching away from Codex (setActivePartition(null)) cancels proactive 15m refresh timer
      manager.setActivePartition(null);
      currentNow += CATALOG_FRESH_MS;
      await vi.advanceTimersByTimeAsync(CATALOG_FRESH_MS);
      assert.equal(fetchCalls, 3);

      // S4 (backoff preserved on switch-away + switch-back):
      // Trigger a 503 failure, switch away and immediately switch back; must honor 15s backoff without immediate GET.
      manager.setActivePartition(route.partitionKey);
      status = 503;
      await manager.ensureCatalog(route, { force: true, wait: true });
      const callsAfter503 = fetchCalls;
      manager.setActivePartition(null);
      manager.setActivePartition(route.partitionKey);
      await vi.advanceTimersByTimeAsync(1_000);
      assert.equal(fetchCalls, callsAfter503);
      status = 200;
      currentNow += 15_000;
      await vi.advanceTimersByTimeAsync(15_000);
      assert.equal(fetchCalls, callsAfter503 + 1);

      // Scheduled 15m refresh respects nextRetryAt from an early 14m55s verifyDefaultEcho 503
      // AND consecutive 503s escalate cleanly to 30s backoff without duplicate timers racing.
      status = 503;
      currentNow += CATALOG_FRESH_MS - 5_000;
      await vi.advanceTimersByTimeAsync(CATALOG_FRESH_MS - 5_000);
      manager.verifyDefaultEcho(route);
      await vi.advanceTimersByTimeAsync(10);
      const callsAfterEarly503 = fetchCalls;
      // Advance 5s to the 15m00s mark: unified timer was replaced to 15m10s so zero GETs fire
      currentNow += 5_000;
      await vi.advanceTimersByTimeAsync(5_000);
      assert.equal(fetchCalls, callsAfterEarly503);
      // Advance 10s to 15m10s: single retry fires and gets a second 503 -> 30s backoff to 15m40s
      currentNow += 10_000;
      await vi.advanceTimersByTimeAsync(10_000);
      assert.equal(fetchCalls, callsAfterEarly503 + 1);
      // Advance 10s (15m20s): still inside 30s backoff -> zero extra GETs
      currentNow += 10_000;
      await vi.advanceTimersByTimeAsync(10_000);
      assert.equal(fetchCalls, callsAfterEarly503 + 1);
      // Advance remaining 20s (15m40s): single retry fires and recovers
      status = 200;
      currentNow += 20_000;
      await vi.advanceTimersByTimeAsync(20_000);
      assert.equal(fetchCalls, callsAfterEarly503 + 2);
      manager.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  test("direct OAuth catalog fetches only same-origin api.openai.com/v1/models and respects PI_OFFLINE", async () => {
    const seenUrls: string[] = [];
    const directToken = makeFakeJwt({
      iss: "https://auth.openai.com",
      sub: "sub_direct",
      client_id: "app_pi",
      aud: "https://api.openai.com/v1",
      scope: "openid chatgpt.tokens.use.direct",
    });
    const directRegistry = makeFakeRegistry({
      source: "stored",
      credential: { type: "oauth", access: directToken },
      authResult: { ok: true, apiKey: directToken },
    });
    const directModel = makeModel({
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
    });

    const onlineManager = new CatalogManager({
      isOffline: () => false,
      fetchImpl: async (url) => {
        seenUrls.push(String(url));
        return new Response(
          JSON.stringify({ data: [{ id: "gpt-6.2-sol", service_tiers: ["priority"] }] }),
          { status: 200 },
        );
      },
    });
    const route = (await onlineManager.resolveRoute(directModel, directRegistry))!;
    assert.equal(route.kind, "direct-oauth");

    const offlineManager = new CatalogManager({
      isOffline: () => true,
      fetchImpl: async (url) => {
        seenUrls.push(String(url));
        return new Response("{}", { status: 200 });
      },
    });
    await offlineManager.ensureCatalog(route, { force: true, wait: true });
    assert.equal(seenUrls.length, 0);

    await onlineManager.ensureCatalog(route, { force: true, wait: true });
    assert.deepEqual(seenUrls, [DIRECT_MODELS_URL]);
    assert.deepEqual(onlineManager.getConfirmedTiers(route.partitionKey, "gpt-6.2-sol"), ["default", "priority"]);
    offlineManager.dispose();
    onlineManager.dispose();
  });

  test("keeps slow fetches alive past 2s, aborts at CATALOG_FETCH_TIMEOUT_MS, and decouples foreground wait budget", async () => {
    vi.useFakeTimers();
    try {
      let currentNow = 10_000;
      const accessToken = makeFakeJwt({
        "https://api.openai.com/auth": { chatgpt_account_id: "acct_slow", chatgpt_user_id: "u_slow" },
      });
      const registry = makeFakeRegistry({
        source: "stored",
        credential: { type: "oauth", access: accessToken, accountId: "acct_slow" },
        authResult: { ok: true, apiKey: accessToken },
      });

      let delayMs = 3_000;
      let fetchCount = 0;
      let abortCount = 0;
      let updates = 0;
      const manager = new CatalogManager({
        now: () => currentNow,
        isOffline: () => false,
        onUpdate: () => {
          updates += 1;
        },
        fetchImpl: (_url, init) =>
          new Promise<Response>((resolve, reject) => {
            fetchCount += 1;
            const timer = setTimeout(() => {
              resolve(
                new Response(
                  JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["fast", "ultrafast"] }] }),
                  { status: 200 },
                ),
              );
            }, delayMs);
            init?.signal?.addEventListener(
              "abort",
              () => {
                abortCount += 1;
                clearTimeout(timer);
                reject(init.signal?.reason ?? new Error("aborted"));
              },
              { once: true },
            );
          }),
      });
      const route = (await manager.resolveRoute(makeModel(), registry))!;

      // Foreground cold lookup stops waiting at FOREGROUND_COLD_WAIT_MS without aborting the shared 3s fetch.
      const fgPromise = manager.lookupCatalog(route, { mode: "foreground" });
      currentNow += FOREGROUND_COLD_WAIT_MS;
      await vi.advanceTimersByTimeAsync(FOREGROUND_COLD_WAIT_MS);
      const fgResult = await fgPromise;
      assert.equal(fgResult.outcome, "pending");
      assert.deepEqual(fgResult.tiers, ["default"]);
      assert.equal(fetchCount, 1);
      assert.equal(abortCount, 0);

      // Shared fetch completes 1s later and notifies UI.
      currentNow += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
      assert.equal(updates, 1);
      assert.deepEqual(manager.getConfirmedTiers(route.partitionKey, "gpt-6.2-sol"), ["default", "priority", "ultrafast"]);

      // Hanging fetch (> CATALOG_FETCH_TIMEOUT_MS) aborts cleanly at 10s as transient failure.
      delayMs = CATALOG_FETCH_TIMEOUT_MS + 2_000;
      const timeoutPromise = manager.lookupCatalog(route, { mode: "interactive", force: true });
      currentNow += CATALOG_FETCH_TIMEOUT_MS;
      await vi.advanceTimersByTimeAsync(CATALOG_FETCH_TIMEOUT_MS);
      const timeoutResult = await timeoutPromise;
      assert.equal(abortCount, 1);
      assert.equal(timeoutResult.outcome, "confirmed"); // Previous fresh snapshot remains valid.

      // Caller signal abort on interactive wait stops waiting without aborting fetch and never triggers TimeoutOverflowWarning.
      manager.invalidatePartition(route.partitionKey);
      delayMs = 3_000;
      const ac = new AbortController();
      const warnings: string[] = [];
      const onWarn = (w: Error) => warnings.push(w.name);
      process.on("warning", onWarn);
      try {
        const waitPromise = manager.lookupCatalog(route, { mode: "interactive", signal: ac.signal });
        currentNow += 400;
        await vi.advanceTimersByTimeAsync(400);
        ac.abort();
        const abortedWait = await waitPromise;
        assert.equal(abortedWait.outcome, "pending");
        assert.equal(abortCount, 1);
        currentNow += 2_600;
        await vi.advanceTimersByTimeAsync(2_600);
        assert.deepEqual(manager.getConfirmedTiers(route.partitionKey, "gpt-6.2-sol"), ["default", "priority", "ultrafast"]);
        assert.equal(warnings.includes("TimeoutOverflowWarning"), false);
      } finally {
        process.off("warning", onWarn);
      }

      manager.dispose();
      assert.equal(vi.getTimerCount(), 0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("bypasses backoff for interactive lookups, runs bounded cold retries, and cancels retries when inactive or rejected", async () => {
    vi.useFakeTimers();
    try {
      let currentNow = 20_000;
      let status = 503;
      let fetchCalls = 0;
      let updates = 0;

      const accessToken = makeFakeJwt({
        "https://api.openai.com/auth": { chatgpt_account_id: "acct_cold", chatgpt_user_id: "u_cold" },
      });
      const registry = makeFakeRegistry({
        source: "stored",
        credential: { type: "oauth", access: accessToken, accountId: "acct_cold" },
        authResult: { ok: true, apiKey: accessToken },
      });

      const manager = new CatalogManager({
        now: () => currentNow,
        isOffline: () => false,
        onUpdate: () => {
          updates += 1;
        },
        fetchImpl: async () => {
          fetchCalls += 1;
          if (status !== 200) return new Response("unavailable", { status });
          return new Response(
            JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["fast", "ultrafast"] }] }),
            { status: 200 },
          );
        },
      });
      const route = (await manager.resolveRoute(makeModel(), registry))!;
      manager.setActivePartition(route.partitionKey);

      // Initial cold failure enters 15s backoff.
      const first = await manager.lookupCatalog(route, { mode: "background" });
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(fetchCalls, 1);
      assert.equal(first.outcome === "pending" || first.outcome === "transient-failure", true);

      // Background and foreground honor backoff (0 new GET).
      currentNow += 2_000;
      const fgBlocked = await manager.lookupCatalog(route, { mode: "foreground" });
      assert.equal(fgBlocked.outcome, "transient-failure");
      assert.equal(fetchCalls, 1);

      // Interactive bypasses backoff immediately.
      const interactiveRetry = await manager.lookupCatalog(route, { mode: "interactive" });
      assert.equal(interactiveRetry.outcome, "transient-failure");
      assert.equal(fetchCalls, 2);

      // Unattended cold retries fire at most MAX_UNATTENDED_COLD_RETRIES times (30s, 60s, 60s, 60s) then stop.
      const beforeUnattended = fetchCalls;
      for (const step of [30_000, 60_000, 60_000, 60_000]) {
        currentNow += step;
        await vi.advanceTimersByTimeAsync(step);
      }
      assert.equal(fetchCalls, beforeUnattended + MAX_UNATTENDED_COLD_RETRIES);

      // Advancing 10 more minutes triggers zero additional unattended polls.
      currentNow += 600_000;
      await vi.advanceTimersByTimeAsync(600_000);
      assert.equal(fetchCalls, beforeUnattended + MAX_UNATTENDED_COLD_RETRIES);

      // Foreground lookup during the final backoff window after exhausting unattended retries
      // resets the cap and re-arms the retry timer at existing nextRetryAt.
      const capResetMgr = new CatalogManager({
        now: () => currentNow,
        isOffline: () => false,
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("unavailable", { status: 503 });
        },
      });
      const capRoute = (await capResetMgr.resolveRoute(makeModel(), registry))!;
      capResetMgr.setActivePartition(capRoute.partitionKey);
      const startCalls = fetchCalls;
      await capResetMgr.lookupCatalog(capRoute, { mode: "background" });
      await vi.advanceTimersByTimeAsync(0);
      for (const step of [15_000, 30_000, 60_000, 60_000]) {
        currentNow += step;
        await vi.advanceTimersByTimeAsync(step);
      }
      assert.equal(fetchCalls, startCalls + 1 + MAX_UNATTENDED_COLD_RETRIES);
      // 1s into the post-cap 60s backoff: foreground message resets unattendedRetries and arms retry for +59s.
      currentNow += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
      await capResetMgr.lookupCatalog(capRoute, { mode: "foreground" });
      assert.equal(fetchCalls, startCalls + 1 + MAX_UNATTENDED_COLD_RETRIES);
      currentNow += 59_000;
      await vi.advanceTimersByTimeAsync(59_000);
      assert.equal(fetchCalls, startCalls + 2 + MAX_UNATTENDED_COLD_RETRIES);
      capResetMgr.dispose();

      // Attended trigger after backoff elapses fetches immediately; switching away cancels the retry timer.
      const beforeAttended = fetchCalls;
      await manager.lookupCatalog(route, { mode: "foreground" });
      assert.equal(fetchCalls, beforeAttended + 1);
      manager.setActivePartition(null);
      currentNow += 120_000;
      await vi.advanceTimersByTimeAsync(120_000);
      assert.equal(fetchCalls, beforeAttended + 1);

      // Reactivating resumes scheduled retry and recovers on 200.
      status = 200;
      manager.setActivePartition(route.partitionKey);
      await vi.advanceTimersByTimeAsync(1);
      assert.equal(fetchCalls, beforeAttended + 2);
      assert.ok(updates >= 1);
      assert.deepEqual(manager.getConfirmedTiers(route.partitionKey, "gpt-6.2-sol"), ["default", "priority", "ultrafast"]);

      // Interactive lookup reuses fresh snapshot with zero GET.
      const cached = await manager.lookupCatalog(route, { mode: "interactive" });
      assert.equal(cached.outcome, "confirmed");
      assert.equal(fetchCalls, beforeAttended + 2);

      // Cold 401/403 eviction never schedules retries.
      status = 403;
      const callsBefore403 = fetchCalls;
      const rejected = await manager.lookupCatalog(route, { mode: "interactive", force: true });
      assert.equal(rejected.outcome, "rejected");
      assert.equal(fetchCalls, callsBefore403 + 1);
      currentNow += 300_000;
      await vi.advanceTimersByTimeAsync(300_000);
      assert.equal(fetchCalls, callsBefore403 + 1);

      manager.dispose();
      assert.equal(vi.getTimerCount(), 0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("shares snapshots via CatalogSnapshotStore, fences out-of-order 200 vs 403, and drops late post-dispose responses", async () => {
    vi.useFakeTimers();
    try {
      let currentNow = 50_000;
      const store = new CatalogSnapshotStore({ now: () => currentNow });
      const accessToken = makeFakeJwt({
        "https://api.openai.com/auth": { chatgpt_account_id: "acct_shared", chatgpt_user_id: "u_shared" },
      });
      const registry = makeFakeRegistry({
        source: "stored",
        credential: { type: "oauth", access: accessToken, accountId: "acct_shared" },
        authResult: { ok: true, apiKey: accessToken },
      });

      // 1) Sequential session handoff via shared store: 0 GET, preserved echo quota, and shared 15m clock.
      let fetchesA = 0;
      const mgrA = new CatalogManager({
        store,
        isOffline: () => false,
        fetchImpl: async () => {
          fetchesA += 1;
          return new Response(
            JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["fast", "ultrafast"] }] }),
            { status: 200 },
          );
        },
      });
      const routeA = (await mgrA.resolveRoute(makeModel(), registry))!;
      await mgrA.lookupCatalog(routeA, { mode: "interactive" });
      assert.equal(fetchesA, 1);
      mgrA.verifyDefaultEcho(routeA);
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(fetchesA, 2);
      mgrA.dispose();

      let fetchesB = 0;
      const mgrB = new CatalogManager({
        store,
        isOffline: () => false,
        fetchImpl: async () => {
          fetchesB += 1;
          return new Response(
            JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["fast", "ultrafast"] }] }),
            { status: 200 },
          );
        },
      });
      const routeB = (await mgrB.resolveRoute(makeModel(), registry))!;
      assert.equal(routeB.partitionKey, routeA.partitionKey);
      mgrB.setActivePartition(routeB.partitionKey);
      const hydrated = await mgrB.lookupCatalog(routeB, { mode: "interactive" });
      assert.equal(hydrated.outcome, "confirmed");
      assert.deepEqual(hydrated.tiers, ["default", "priority", "ultrafast"]);
      assert.equal(fetchesB, 0);

      // Early echo quota carried across sessions on the same window.
      mgrB.verifyDefaultEcho(routeB);
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(fetchesB, 0);

      // Hydrated 15m proactive refresh fires from original fetchedAt.
      currentNow += CATALOG_FRESH_MS;
      await vi.advanceTimersByTimeAsync(CATALOG_FRESH_MS);
      assert.equal(fetchesB, 1);
      mgrB.dispose();

      // 2) Overlapping sessions: stale 200 settling AFTER a newer 403 eviction must NOT resurrect entitlements.
      store.clear();
      let releaseSlow200!: (res: Response) => void;
      let updatesSlow = 0;
      const mgrSlow = new CatalogManager({
        store,
        isOffline: () => false,
        onUpdate: () => {
          updatesSlow += 1;
        },
        fetchImpl: () =>
          new Promise<Response>((resolve) => {
            releaseSlow200 = resolve;
          }),
      });
      const mgrEvict = new CatalogManager({
        store,
        isOffline: () => false,
        fetchImpl: async () => new Response("forbidden", { status: 403 }),
      });
      const rSlow = (await mgrSlow.resolveRoute(makeModel(), registry))!;
      const rEvict = (await mgrEvict.resolveRoute(makeModel(), registry))!;
      const slowFetchPromise = mgrSlow.lookupCatalog(rSlow, { mode: "interactive" });
      await mgrEvict.lookupCatalog(rEvict, { mode: "interactive" });
      assert.equal(updatesSlow, 1); // Eviction notified the overlapping active manager immediately.

      // Now the earlier 200 settles late; fence rejects writing back into store.
      releaseSlow200(
        new Response(
          JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["fast", "ultrafast"] }] }),
          { status: 200 },
        ),
      );
      await slowFetchPromise;
      assert.deepEqual(mgrSlow.getConfirmedTiers(rSlow.partitionKey, "gpt-6.2-sol"), ["default"]);
      assert.equal(store.size, 0);
      mgrSlow.dispose();
      mgrEvict.dispose();

      // 2b) Overlapping sessions: older 200 (Ultrafast) settling AFTER newer 200 (Fast) must NOT overwrite Fast,
      // and older 403 settling AFTER newer 200 (Fast) must NOT evict Fast.
      for (const staleResponse of [
        new Response(
          JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["fast", "ultrafast"] }] }),
          { status: 200 },
        ),
        new Response("forbidden", { status: 403 }),
      ]) {
        store.clear();
        let releaseOlder!: (res: Response) => void;
        const mgrOlder = new CatalogManager({
          store,
          isOffline: () => false,
          fetchImpl: () =>
            new Promise<Response>((resolve) => {
              releaseOlder = resolve;
            }),
        });
        const mgrNewer = new CatalogManager({
          store,
          isOffline: () => false,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["fast"] }] }),
              { status: 200 },
            ),
        });
        const rOlder = (await mgrOlder.resolveRoute(makeModel(), registry))!;
        const rNewer = (await mgrNewer.resolveRoute(makeModel(), registry))!;
        const olderPromise = mgrOlder.lookupCatalog(rOlder, { mode: "interactive" });
        await mgrNewer.lookupCatalog(rNewer, { mode: "interactive" });
        assert.deepEqual(mgrNewer.getConfirmedTiers(rNewer.partitionKey, "gpt-6.2-sol"), ["default", "priority"]);

        releaseOlder(staleResponse);
        await olderPromise;
        assert.deepEqual(mgrNewer.getConfirmedTiers(rNewer.partitionKey, "gpt-6.2-sol"), ["default", "priority"]);
        assert.equal(store.size, 1);
        mgrOlder.dispose();
        mgrNewer.dispose();
      }

      // 2c) Older transient failure (503 or network/timeout error) settling AFTER newer 403 must keep
      // outcome "rejected" and must NOT re-arm background retries.
      for (const mode of ["503", "throw"] as const) {
        store.clear();
        let olderFetches = 0;
        let resolveOlder!: (res: Response) => void;
        let rejectOlder!: (err: Error) => void;
        const mgrOlder = new CatalogManager({
          store,
          isOffline: () => false,
          fetchImpl: () => {
            olderFetches += 1;
            return new Promise<Response>((resolve, reject) => {
              resolveOlder = resolve;
              rejectOlder = reject;
            });
          },
        });
        const mgrNewer = new CatalogManager({
          store,
          isOffline: () => false,
          fetchImpl: async () => new Response("forbidden", { status: 403 }),
        });
        const rOlder = (await mgrOlder.resolveRoute(makeModel(), registry))!;
        const rNewer = (await mgrNewer.resolveRoute(makeModel(), registry))!;
        mgrOlder.setActivePartition(rOlder.partitionKey);
        const olderPromise = mgrOlder.lookupCatalog(rOlder, { mode: "interactive" });
        await mgrNewer.lookupCatalog(rNewer, { mode: "interactive" });

        if (mode === "503") {
          resolveOlder(new Response("upstream unavailable", { status: 503 }));
        } else {
          rejectOlder(new Error("socket hang up"));
        }
        const staleOutcome = await olderPromise;
        assert.equal(staleOutcome.outcome, "rejected");
        assert.equal(olderFetches, 1);

        currentNow += 15_000;
        await vi.advanceTimersByTimeAsync(15_000);
        assert.equal(olderFetches, 1);
        mgrOlder.dispose();
        mgrNewer.dispose();
      }

      // 2d) Scheduled retry awaiting validateRouteForRefresh must abort if a 403 evicts the partition
      // during validation — both when the 403 request starts during validation and when it started earlier (at t=14s).
      for (const startNewerBeforeValidation of [false, true]) {
        store.clear();
        let olderFetches = 0;
        let releaseValidation!: (route: Awaited<ReturnType<CatalogManager["resolveRoute"]>>) => void;
        let releaseNewer!: (res: Response) => void;
        const mgrOlder = new CatalogManager({
          store,
          isOffline: () => false,
          validateRouteForRefresh: () =>
            new Promise((resolve) => {
              releaseValidation = resolve;
            }),
          fetchImpl: async () => {
            olderFetches += 1;
            return new Response("upstream unavailable", { status: 503 });
          },
        });
        const mgrNewer = new CatalogManager({
          store,
          isOffline: () => false,
          fetchImpl: () =>
            startNewerBeforeValidation
              ? new Promise<Response>((resolve) => {
                  releaseNewer = resolve;
                })
              : Promise.resolve(new Response("forbidden", { status: 403 })),
        });
        const rOlder = (await mgrOlder.resolveRoute(makeModel(), registry))!;
        const rNewer = (await mgrNewer.resolveRoute(makeModel(), registry))!;
        mgrOlder.setActivePartition(rOlder.partitionKey);
        await mgrOlder.lookupCatalog(rOlder, { mode: "interactive" });
        assert.equal(olderFetches, 1);

        let newerPromise: Promise<unknown> | undefined;
        if (startNewerBeforeValidation) {
          // Newer manager starts its GET at t=14s (before t=15s validation begins).
          currentNow += 14_000;
          await vi.advanceTimersByTimeAsync(14_000);
          newerPromise = mgrNewer.lookupCatalog(rNewer, { mode: "interactive" });
          currentNow += 1_000;
          await vi.advanceTimersByTimeAsync(1_000);
        } else {
          // Advance 15s: scheduled cold retry enters validateRouteForRefresh and pauses.
          currentNow += 15_000;
          await vi.advanceTimersByTimeAsync(15_000);
        }
        assert.equal(olderFetches, 1);

        // Newer manager's 403 eviction commits while older manager's route validation is pending.
        if (startNewerBeforeValidation) {
          releaseNewer(new Response("forbidden", { status: 403 }));
          await newerPromise;
        } else {
          const rejected = await mgrNewer.lookupCatalog(rNewer, { mode: "interactive" });
          assert.equal(rejected.outcome, "rejected");
        }

        // Resume older route validation: committed-version check must stop it from firing GET #2 or further retries.
        releaseValidation(rOlder);
        await vi.advanceTimersByTimeAsync(0);
        assert.equal(olderFetches, 1);

        currentNow += 30_000;
        await vi.advanceTimersByTimeAsync(30_000);
        assert.equal(olderFetches, 1);
        mgrOlder.dispose();
        mgrNewer.dispose();
      }

      // 3) Late response after dispose() from a fetch that ignores AbortSignal causes zero side effects.
      store.clear();
      let resolveLate!: (res: Response) => void;
      let updatesAfterDispose = 0;
      const mgrLate = new CatalogManager({
        store,
        isOffline: () => false,
        onUpdate: () => {
          updatesAfterDispose += 1;
        },
        fetchImpl: () =>
          new Promise<Response>((resolve) => {
            // Deliberately ignore init.signal to test late settlement after dispose().
            resolveLate = resolve;
          }),
      });
      const rLate = (await mgrLate.resolveRoute(makeModel(), registry))!;
      const lateLookup = mgrLate.lookupCatalog(rLate, { mode: "interactive" });
      mgrLate.dispose();
      assert.equal(vi.getTimerCount(), 0);
      resolveLate(
        new Response(
          JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["fast", "ultrafast"] }] }),
          { status: 200 },
        ),
      );
      await lateLookup;
      assert.equal(updatesAfterDispose, 0);
      assert.equal(store.size, 0);
      assert.equal(vi.getTimerCount(), 0);

      // 4) Offline behavior with 14m (fresh) vs 16m (grace) stored snapshots: zero network, zero timers.
      store.clear();
      let offlineMode = false;
      let offlineFetchCalls = 0;
      const mgrOff = new CatalogManager({
        store,
        isOffline: () => offlineMode,
        fetchImpl: async () => {
          offlineFetchCalls += 1;
          return new Response(
            JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["fast", "ultrafast"] }] }),
            { status: 200 },
          );
        },
      });
      const rOff = (await mgrOff.resolveRoute(makeModel(), registry))!;
      await mgrOff.lookupCatalog(rOff, { mode: "interactive" });
      assert.equal(offlineFetchCalls, 1);
      mgrOff.dispose();

      offlineMode = true;
      const mgrOffCheck = new CatalogManager({
        store,
        isOffline: () => offlineMode,
        fetchImpl: async () => {
          offlineFetchCalls += 1;
          return new Response("{}", { status: 200 });
        },
      });
      // At 14m: fresh snapshot readable offline; verifyDefaultEcho & setActivePartition make 0 GETs and arm 0 timers.
      currentNow += 14 * 60 * 1000;
      mgrOffCheck.setActivePartition(rOff.partitionKey);
      assert.deepEqual(mgrOffCheck.getConfirmedTiers(rOff.partitionKey, "gpt-6.2-sol"), ["default", "priority", "ultrafast"]);
      mgrOffCheck.verifyDefaultEcho(rOff);
      assert.equal(offlineFetchCalls, 1);
      assert.equal(vi.getTimerCount(), 0);

      // At 16m: grace snapshot is NOT usable offline; zero GETs, zero timers.
      currentNow += 2 * 60 * 1000;
      const offLookup = await mgrOffCheck.lookupCatalog(rOff, { mode: "interactive" });
      assert.equal(offLookup.outcome, "offline");
      assert.deepEqual(offLookup.tiers, ["default"]);
      assert.equal(offlineFetchCalls, 1);
      assert.equal(vi.getTimerCount(), 0);
      mgrOffCheck.dispose();

      // 5) Store LRU bound, negative age rejection, and separate-store HMAC isolation.
      const lruStore = new CatalogSnapshotStore({ now: () => currentNow });
      const otherStore = new CatalogSnapshotStore({ now: () => currentNow });
      assert.notEqual(lruStore.hmacKey(["same"]), otherStore.hmacKey(["same"]));
      const dummyDecoded = { models: new Map([["gpt-6.2-sol", ["default", "priority"] as const]]) };
      for (let i = 0; i < CATALOG_STORE_MAX_PARTITIONS + 3; i += 1) {
        const key = `part_${i}`;
        lruStore.writeIfCurrent(key, { snapshot: dummyDecoded, fetchedAt: currentNow }, lruStore.captureFence(), currentNow);
      }
      assert.equal(lruStore.size, CATALOG_STORE_MAX_PARTITIONS);
      assert.equal(lruStore.read("part_0", currentNow), undefined);
      assert.equal(lruStore.read(`part_${CATALOG_STORE_MAX_PARTITIONS + 2}`, currentNow - 1), undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  test("preserves direct header source precedence, case-insensitive conflicts, explicit null deletion, and empty override", async () => {
    const directToken = makeFakeJwt({
      iss: "https://auth.openai.com",
      sub: "sub_hdr_conflict",
      client_id: "app_pi",
      aud: "https://api.openai.com/v1",
      scope: "openid chatgpt.tokens.use.direct",
    });
    const directRegistry = makeFakeRegistry({
      source: "stored",
      credential: { type: "oauth", access: directToken },
      authResult: { ok: true, apiKey: directToken },
    });
    const directModel = makeModel({ provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" });
    const manager = new CatalogManager({ isOffline: () => false });
    const prevOrg = process.env.OPENAI_ORG_ID;
    const prevProj = process.env.OPENAI_PROJECT_ID;
    const prevCustom = process.env.OPENAI_CUSTOM_HEADERS;
    try {
      process.env.OPENAI_ORG_ID = "org_env";
      process.env.OPENAI_PROJECT_ID = "proj_env";
      delete process.env.OPENAI_CUSTOM_HEADERS;

      // Within the same source, first case-insensitive key wins; explicit null blocks env fallback; empty string overrides env.
      const routeNull = await manager.resolveRoute(directModel, directRegistry, {
        runtimeHeaders: {
          "openai-organization": "org_first",
          "OPENAI-ORGANIZATION": "org_second",
          "openai-project": null as unknown as string,
        },
      });
      assert.ok(routeNull);
      assert.equal(routeNull.forwardHeaders["OpenAI-Organization"], "org_first");
      assert.equal(Object.hasOwn(routeNull.forwardHeaders, "OpenAI-Project"), false);

      const routeEmpty = await manager.resolveRoute(directModel, directRegistry, {
        runtimeHeaders: { "OpenAI-Organization": "" },
      });
      assert.ok(routeEmpty);
      assert.equal(routeEmpty.forwardHeaders["OpenAI-Organization"], "");
      assert.equal(routeEmpty.forwardHeaders["OpenAI-Project"], "proj_env");

      // Explicit null on Authorization bypasses the route completely.
      const routeStrippedAuth = await manager.resolveRoute(directModel, directRegistry, {
        runtimeHeaders: { authorization: null as unknown as string },
      });
      assert.equal(routeStrippedAuth, undefined);
    } finally {
      if (prevOrg === undefined) delete process.env.OPENAI_ORG_ID;
      else process.env.OPENAI_ORG_ID = prevOrg;
      if (prevProj === undefined) delete process.env.OPENAI_PROJECT_ID;
      else process.env.OPENAI_PROJECT_ID = prevProj;
      if (prevCustom === undefined) delete process.env.OPENAI_CUSTOM_HEADERS;
      else process.env.OPENAI_CUSTOM_HEADERS = prevCustom;
      manager.dispose();
    }
  });
});
