import assert from "node:assert/strict";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { describe, test, vi } from "vitest";
import { withEnv } from "../../../test-support/env.js";
import {
  CATALOG_FRESH_MS,
  CATALOG_GRACE_CUTOFF_MS,
  CODEX_MODELS_URL,
  CatalogManager,
  DIRECT_MODELS_URL,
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
});

describe("versioned Codex and Direct catalog decoders", () => {
  test("decodes Codex 0.172.0 service_tiers, fast->priority normalization, empty array override, and duplicate conflict", () => {
    const decoded = decodeCodexCatalog({
      models: [
        { slug: "gpt-6.2-sol", service_tiers: ["default", "fast", "ultrafast", "experimental_x"] },
        { slug: "gpt-6.2-astra", service_tiers: ["priority"] },
        { slug: "gpt-explicit-none", service_tiers: [], additional_speed_tiers: ["fast"] },
        { slug: "gpt-legacy", additional_speed_tiers: ["fast"] },
        { slug: "gpt-dup", service_tiers: ["fast"] },
        { slug: "gpt-dup", service_tiers: ["ultrafast"] },
      ],
    });
    assert.ok(decoded);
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
});
