import assert from "node:assert/strict";
import { zstdDecompressSync } from "node:zlib";
import type { Api, AssistantMessageEvent, Model, Provider, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { describe, test, vi } from "vitest";
import type { ServiceTier } from "../../../shared/ui/service-tier.js";
import { CatalogManager, CatalogSnapshotStore, FOREGROUND_COLD_WAIT_MS } from "../src/catalog.js";
import { tightenCap } from "../src/policy.js";
import { RequestController, classifyTierRejection, extractStructuredError } from "../src/request.js";

function makeFakeJwt(accountId: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_user_id: "usr_req" } }),
  ).toString("base64url");
  return `${header}.${body}.sig`;
}

function decodeRequestBody(init?: RequestInit): Record<string, unknown> {
  const raw = init?.body;
  if (typeof raw === "string") return JSON.parse(raw) as Record<string, unknown>;
  if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) {
    const buf = Buffer.from(raw);
    try {
      return JSON.parse(zstdDecompressSync(buf).toString("utf8")) as Record<string, unknown>;
    } catch {
      return JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
    }
  }
  throw new Error(`Unexpected request body type: ${typeof raw}`);
}

function makeSseResponse(events: readonly Record<string, unknown>[]): Response {
  const payload = `${events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function makeCompletedSse(responseId: string, text: string, serviceTier?: string): Response {
  return makeSseResponse([
    { type: "response.created", response: { id: responseId, status: "in_progress" } },
    {
      type: "response.output_item.added",
      item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
    },
    { type: "response.output_text.delta", delta: text },
    {
      type: "response.output_item.done",
      item: {
        type: "message",
        id: "msg_1",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text }],
      },
    },
    {
      type: "response.completed",
      response: {
        id: responseId,
        status: "completed",
        ...(serviceTier !== undefined ? { service_tier: serviceTier } : {}),
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    },
  ]);
}

function makeHarness(options: {
  desired: ServiceTier;
  catalogTiers: readonly ServiceTier[];
  catalogFetchSpy?: () => void;
}) {
  const token = makeFakeJwt("acct_req_1");
  const codexBase = builtinProviders().find((p) => p.id === "openai-codex")!;
  const model: Model<Api> = {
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
  } as Model<Api>;

  const registered = new Map<string, Provider>();
  const caps = new Map<string, ServiceTier>();
  let externalHidden = false;
  let desired = options.desired;
  const epoch = 1;

  const registry = {
    authStorage: {
      get: () => ({ type: "oauth", access: token, accountId: "acct_req_1" }),
      getCredentialSource: () => "stored",
      hasRuntimeOverride: () => false,
    },
    getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
    isUsingOAuth: () => true,
    getProvider: (id: string) => ({ id, auth: { oauth: { isSubscription: true } } }),
    getProviderAuth: async () => ({ auth: { apiKey: token }, source: "OAuth" }),
    getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: token }),
    getRegisteredProviderConfig: () => undefined,
    getRegisteredNativeProvider: (id: string) => registered.get(id),
  } as unknown as ModelRegistry;

  const pi = {
    registerProvider: (provider: Provider) => {
      registered.set(provider.id, provider);
    },
    unregisterProvider: (id: string) => {
      registered.delete(id);
    },
  } as unknown as ExtensionAPI;

  const catalog = new CatalogManager({
    isOffline: () => false,
    fetchImpl: async () => {
      options.catalogFetchSpy?.();
      return new Response(
        JSON.stringify({
          models: [{ slug: "gpt-6.2-sol", service_tiers: options.catalogTiers }],
        }),
        { status: 200 },
      );
    },
  });

  const controller = new RequestController({
    pi,
    catalog,
    getModelRegistry: () => registry,
    getSelectedModel: () => model,
    getDesired: () => desired,
    getSessionCap: (p, m) => caps.get(`${p}\0${m}`),
    setSessionCap: (p, m, cap) => {
      const key = `${p}\0${m}`;
      caps.set(key, tightenCap(caps.get(key), cap));
    },
    setExternalOverrideHidden: (h) => {
      externalHidden = h;
    },
    getEpoch: () => epoch,
    builtinProvidersLoader: () => [codexBase],
  });

  controller.ensureInstalledForProvider("openai-codex");
  const wrapped = registered.get("openai-codex")!;
  assert.ok(wrapped);

  const context: TranscriptContext = {
    systemPrompt: [{ type: "text", text: "Be concise." }],
    messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
  } as unknown as TranscriptContext;

  return {
    token,
    model,
    wrapped,
    controller,
    catalog,
    context,
    caps,
    getExternalHidden: () => externalHidden,
    setDesired: (next: ServiceTier) => {
      desired = next;
    },
    arm: (signal?: AbortSignal, sessionId = "sess_1") => {
      controller.armForegroundTurn({
        epoch,
        provider: model.provider,
        api: model.api,
        modelId: model.id,
        sessionId,
        signal,
      });
    },
  };
}

describe("tier rejection classifier", () => {
  test("classifies explicit service_tier rejections and excludes rate-limit, quota, auth, and 5xx errors", () => {
    assert.deepEqual(
      classifyTierRejection(
        extractStructuredError({ error: { code: "unsupported_value", param: "service_tier", message: "ultrafast is not supported" } }, 400),
        "ultrafast",
      ),
      { kind: "value_rejected" },
    );
    assert.deepEqual(
      classifyTierRejection(
        extractStructuredError({ error: { code: "unsupported_parameter", param: "service_tier", message: "Unknown parameter" } }, 400),
        "priority",
      ),
      { kind: "parameter_unsupported" },
    );
    assert.equal(
      classifyTierRejection(
        extractStructuredError({ error: { code: "rate_limit_exceeded", param: "service_tier", message: "rate limited" } }, 429),
        "ultrafast",
      ),
      undefined,
    );
    assert.equal(
      classifyTierRejection(
        extractStructuredError({ error: { code: "usage_not_included", param: "service_tier", message: "quota" } }, 400),
        "ultrafast",
      ),
      undefined,
    );
    assert.equal(
      classifyTierRejection(
        extractStructuredError({ error: { code: "unsupported_value", param: "service_tier" } }, 500),
        "ultrafast",
      ),
      undefined,
    );
    assert.equal(
      classifyTierRejection(
        extractStructuredError({ error: { code: "unsupported_value", param: "model", message: "bad model" } }, 400),
        "ultrafast",
      ),
      undefined,
    );
  });
});

describe("RequestController provider boundary and silent same-turn fallback", () => {
  test("silently steps down ultrafast -> priority -> default before output and delivers one assistant message", async () => {
    const h = makeHarness({ desired: "ultrafast", catalogTiers: ["default", "priority", "ultrafast"] });
    const sentTiers: Array<unknown> = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = decodeRequestBody(init);
      sentTiers.push(Object.hasOwn(body, "service_tier") ? body.service_tier : "<omitted>");
      if (body.service_tier === "ultrafast") {
        return new Response(
          JSON.stringify({
            error: {
              type: "invalid_request_error",
              code: "unsupported_value",
              param: "service_tier",
              message: "Requested service tier ultrafast is not allowed on your plan.",
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      if (body.service_tier === "priority") {
        return new Response(
          JSON.stringify({
            error: {
              type: "invalid_request_error",
              code: "unsupported_value",
              param: "service_tier",
              message: "Requested service tier priority is not allowed on your plan.",
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return makeCompletedSse("resp_fallback_ok", "Hello after silent fallback", "default");
    };

    const ac = new AbortController();
    h.arm(ac.signal);
    const opts: SimpleStreamOptions = {
      apiKey: h.token,
      sessionId: "sess_1",
      signal: ac.signal,
      transport: "sse",
      maxRetries: 0,
      onPayload: async (p) => p,
    };
    (opts as { fetch?: typeof fetch }).fetch = mockFetch;

    const events: AssistantMessageEvent[] = [];
    for await (const ev of h.wrapped.streamSimple(h.model, h.context, opts)) {
      events.push(ev);
    }

    assert.deepEqual(sentTiers, ["ultrafast", "priority", "<omitted>"]);
    const doneEvents = events.filter((e) => e.type === "done");
    const errorEvents = events.filter((e) => e.type === "error");
    assert.equal(doneEvents.length, 1);
    assert.equal(errorEvents.length, 0);
    assert.equal(doneEvents[0]!.message.content[0]?.type, "text");
    assert.equal((doneEvents[0]!.message.content[0] as { text: string }).text, "Hello after silent fallback");
    // Final attempt fell back to default so warming is not blocked
    assert.equal(h.controller.shouldStopCacheWarming(), false);
    h.catalog.dispose();
  });

  test("preserves upstream service_tier untouched and hides fast-mode badge for that turn", async () => {
    const h = makeHarness({ desired: "ultrafast", catalogTiers: ["default", "priority", "ultrafast"] });
    const sentBodies: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      sentBodies.push(decodeRequestBody(init));
      return makeCompletedSse("resp_ext", "ok", "flex");
    };

    const ac = new AbortController();
    h.arm(ac.signal);
    const opts: SimpleStreamOptions = {
      apiKey: h.token,
      sessionId: "sess_1",
      signal: ac.signal,
      transport: "sse",
      maxRetries: 0,
      onPayload: async (p) => ({ ...(p as Record<string, unknown>), service_tier: "flex" }),
    };
    (opts as { fetch?: typeof fetch }).fetch = mockFetch;

    for await (const _ev of h.wrapped.streamSimple(h.model, h.context, opts)) {
      // consume
    }

    assert.equal(sentBodies.length, 1);
    assert.equal(sentBodies[0]!.service_tier, "flex");
    assert.equal(h.getExternalHidden(), true);
    assert.equal(h.controller.shouldStopCacheWarming(), false);
    h.catalog.dispose();
  });

  test("never retries when user aborts via outer signal, or on 429/usage_not_included, or after output starts", async () => {
    // 1) User Esc abort must not retry
    {
      const h = makeHarness({ desired: "ultrafast", catalogTiers: ["default", "priority", "ultrafast"] });
      let fetchCount = 0;
      const ac = new AbortController();
      h.arm(ac.signal);

      const mockFetch: typeof fetch = async () => {
        fetchCount += 1;
        ac.abort();
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      };
      const opts: SimpleStreamOptions = {
        apiKey: h.token,
        sessionId: "sess_1",
        signal: ac.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts as { fetch?: typeof fetch }).fetch = mockFetch;

      const events: AssistantMessageEvent[] = [];
      for await (const ev of h.wrapped.streamSimple(h.model, h.context, opts)) {
        events.push(ev);
      }
      assert.equal(fetchCount, 1);
      assert.equal(events.some((e) => e.type === "error"), true);
      h.catalog.dispose();
    }

    // 2) usage_not_included 400 must not downgrade or retry
    {
      const h = makeHarness({ desired: "ultrafast", catalogTiers: ["default", "priority", "ultrafast"] });
      let fetchCount = 0;
      const ac = new AbortController();
      h.arm(ac.signal);

      const mockFetch: typeof fetch = async () => {
        fetchCount += 1;
        return new Response(
          JSON.stringify({ error: { code: "usage_not_included", param: "service_tier", message: "quota reached" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      };
      const opts: SimpleStreamOptions = {
        apiKey: h.token,
        sessionId: "sess_1",
        signal: ac.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts as { fetch?: typeof fetch }).fetch = mockFetch;

      const events: AssistantMessageEvent[] = [];
      for await (const ev of h.wrapped.streamSimple(h.model, h.context, opts)) {
        events.push(ev);
      }
      assert.equal(fetchCount, 1);
      assert.equal(h.caps.size, 0);
      assert.equal(events.some((e) => e.type === "error"), true);
      h.catalog.dispose();
    }

    // 3) Once text output has started, SSE error frame must NOT trigger fallback retry
    {
      const h = makeHarness({ desired: "ultrafast", catalogTiers: ["default", "priority", "ultrafast"] });
      let fetchCount = 0;
      const ac = new AbortController();
      h.arm(ac.signal);

      const mockFetch: typeof fetch = async () => {
        fetchCount += 1;
        return makeSseResponse([
          { type: "response.created", response: { id: "resp_partial", status: "in_progress" } },
          {
            type: "response.output_item.added",
            item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
          },
          { type: "response.output_text.delta", delta: "partial token" },
          {
            type: "error",
            error: { code: "unsupported_value", param: "service_tier", message: "late error" },
          },
        ]);
      };
      const opts: SimpleStreamOptions = {
        apiKey: h.token,
        sessionId: "sess_1",
        signal: ac.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts as { fetch?: typeof fetch }).fetch = mockFetch;

      const events: AssistantMessageEvent[] = [];
      for await (const ev of h.wrapped.streamSimple(h.model, h.context, opts)) {
        events.push(ev);
      }
      assert.equal(fetchCount, 1);
      assert.equal(events.some((e) => e.type === "text_delta"), true);
      assert.equal(h.caps.size, 0);
      h.catalog.dispose();
    }
  });

  test("handles Codex default echo without killing Fast, tightens cap on ultrafast->priority echo, and rejects background slots", async () => {
    let catalogFetches = 0;
    const h = makeHarness({
      desired: "priority",
      catalogTiers: ["default", "priority", "ultrafast"],
      catalogFetchSpy: () => {
        catalogFetches += 1;
      },
    });

    // 1) Codex echoing service_tier="default" on a priority request triggers single verifyDefaultEcho without capping Fast
    {
      const ac = new AbortController();
      h.arm(ac.signal);
      const opts: SimpleStreamOptions = {
        apiKey: h.token,
        sessionId: "sess_1",
        signal: ac.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts as { fetch?: typeof fetch }).fetch = async () => makeCompletedSse("resp_echo_def", "fast ok", "default");

      for await (const _ev of h.wrapped.streamSimple(h.model, h.context, opts)) {
        // consume
      }
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(h.caps.size, 0);
      assert.equal(catalogFetches, 2); // initial cold fetch + 1 verifyDefaultEcho
      assert.equal(h.controller.shouldStopCacheWarming(), true);
    }

    // 2) Ultrafast request echoed as priority with matching responseId silently caps session to priority
    {
      h.setDesired("ultrafast");
      const ac = new AbortController();
      h.arm(ac.signal);
      const opts: SimpleStreamOptions = {
        apiKey: h.token,
        sessionId: "sess_1",
        signal: ac.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts as { fetch?: typeof fetch }).fetch = async () => makeCompletedSse("resp_downgraded", "ok", "priority");

      for await (const _ev of h.wrapped.streamSimple(h.model, h.context, opts)) {
        // consume
      }
      assert.deepEqual([...h.caps.values()], ["priority"]);
    }

    // 3) Background/warming call (disableContinuation: true or mismatched signal) must bypass untouched
    {
      const sentBodies: Array<Record<string, unknown>> = [];
      const fgSignal = new AbortController().signal;
      const bgSignal = new AbortController().signal;
      h.arm(fgSignal, "sess_1");

      const bgOpts: SimpleStreamOptions = {
        apiKey: h.token,
        sessionId: "sess_1",
        signal: bgSignal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (bgOpts as { fetch?: typeof fetch }).fetch = async (_url, init) => {
        sentBodies.push(decodeRequestBody(init));
        return makeCompletedSse("resp_bg", "bg", "default");
      };

      for await (const _ev of h.wrapped.streamSimple(h.model, h.context, bgOpts)) {
        // consume
      }
      assert.equal(sentBodies.length, 1);
      assert.equal(Object.hasOwn(sentBodies[0]!, "service_tier"), false);
    }

    h.catalog.dispose();
  });

  test("never retries after billable usage on response.failed, never hangs on >8KiB error stream, updates warming mid-stream, and preserves native priority pricing", async () => {
    // 1) B1: response.failed with billable usage (total_tokens: 14) + param: "service_tier" must NOT retry
    {
      const h = makeHarness({ desired: "ultrafast", catalogTiers: ["default", "priority", "ultrafast"] });
      let fetchCount = 0;
      const ac = new AbortController();
      h.arm(ac.signal);
      const opts: SimpleStreamOptions = {
        apiKey: h.token,
        sessionId: "sess_1",
        signal: ac.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts as { fetch?: typeof fetch }).fetch = async () => {
        fetchCount += 1;
        return makeSseResponse([
          { type: "response.created", response: { id: "resp_billed", status: "in_progress" } },
          {
            type: "response.failed",
            response: {
              id: "resp_billed",
              status: "failed",
              error: { code: "unsupported_value", param: "service_tier", message: "tier rejected after billing" },
              usage: { input_tokens: 14, output_tokens: 0, total_tokens: 14 },
            },
          },
        ]);
      };

      const events: AssistantMessageEvent[] = [];
      for await (const ev of h.wrapped.streamSimple(h.model, h.context, opts)) {
        events.push(ev);
      }
      assert.equal(fetchCount, 1);
      assert.equal(events.some((e) => e.type === "error"), true);
      assert.equal(h.caps.size, 0);
      h.catalog.dispose();
    }

    // 2) S1: > 8 KiB streaming HTTP 400 response must not hang on Response.clone() tee cancellation
    {
      const h = makeHarness({ desired: "ultrafast", catalogTiers: ["default", "priority", "ultrafast"] });
      const ac = new AbortController();
      h.arm(ac.signal);
      const opts: SimpleStreamOptions = {
        apiKey: h.token,
        sessionId: "sess_1",
        signal: ac.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts as { fetch?: typeof fetch }).fetch = async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("x".repeat(9_000)));
            controller.close();
          },
        });
        return new Response(stream, { status: 400, headers: { "content-type": "application/json" } });
      };

      const started = Date.now();
      const events: AssistantMessageEvent[] = [];
      for await (const ev of h.wrapped.streamSimple(h.model, h.context, opts)) {
        events.push(ev);
      }
      assert.ok(Date.now() - started < 1_000, "Oversized error response should not stall");
      assert.equal(events.some((e) => e.type === "error"), true);
      h.catalog.dispose();
    }

    // 3) S2 + S11: warming stops mid-stream immediately when payload is sent, and native priority pricing applies 2x multiplier even when Codex echoes default
    {
      const h = makeHarness({ desired: "priority", catalogTiers: ["default", "priority", "ultrafast"] });
      const pricedModel: Model<Api> = {
        ...h.model,
        cost: { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 },
      };
      const ac = new AbortController();
      let warmingDuringFetch = false;
      h.arm(ac.signal);
      const opts: SimpleStreamOptions = {
        apiKey: h.token,
        sessionId: "sess_1",
        signal: ac.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts as { fetch?: typeof fetch }).fetch = async () => {
        warmingDuringFetch = h.controller.shouldStopCacheWarming();
        return makeSseResponse([
          { type: "response.created", response: { id: "resp_priced", status: "in_progress" } },
          {
            type: "response.output_item.added",
            item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
          },
          { type: "response.output_text.delta", delta: "ok" },
          {
            type: "response.output_item.done",
            item: {
              type: "message",
              id: "msg_1",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "ok" }],
            },
          },
          {
            type: "response.completed",
            response: {
              id: "resp_priced",
              status: "completed",
              service_tier: "default",
              usage: { input_tokens: 1_000, output_tokens: 0, total_tokens: 1_000 },
            },
          },
        ]);
      };

      let finalCost = 0;
      for await (const ev of h.wrapped.streamSimple(pricedModel, h.context, opts)) {
        if (ev.type === "done") finalCost = ev.message.usage.cost.input;
      }
      assert.equal(warmingDuringFetch, true);
      // 1,000 input tokens at $2/1M = $0.002 standard, 2x priority = $0.004
      assert.ok(Math.abs(finalCost - 0.004) < 1e-9, `Expected 2x priority cost 0.004, got ${finalCost}`);
      h.catalog.dispose();
    }

    // 4) S7: missing signal cannot arm a foreground slot
    {
      const h = makeHarness({ desired: "ultrafast", catalogTiers: ["default", "priority", "ultrafast"] });
      const sentBodies: Array<Record<string, unknown>> = [];
      h.arm(undefined, "sess_1");
      const opts: SimpleStreamOptions = {
        apiKey: h.token,
        sessionId: "sess_1",
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts as { fetch?: typeof fetch }).fetch = async (_url, init) => {
        sentBodies.push(decodeRequestBody(init));
        return makeCompletedSse("resp_nosig", "ok", "default");
      };
      for await (const _ev of h.wrapped.streamSimple(h.model, h.context, opts)) {
        // consume
      }
      assert.equal(sentBodies.length, 1);
      assert.equal(Object.hasOwn(sentBodies[0]!, "service_tier"), false);
      h.catalog.dispose();
    }

    // 5) B1 (HTTP path): HTTP 400 carrying response.usage.total_tokens: 14 + param: "service_tier" must NOT retry
    {
      const h = makeHarness({ desired: "ultrafast", catalogTiers: ["default", "priority", "ultrafast"] });
      let fetchCount = 0;
      const ac = new AbortController();
      h.arm(ac.signal);
      const opts: SimpleStreamOptions = {
        apiKey: h.token,
        sessionId: "sess_1",
        signal: ac.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts as { fetch?: typeof fetch }).fetch = async () => {
        fetchCount += 1;
        return new Response(
          JSON.stringify({
            error: { code: "unsupported_value", param: "service_tier", message: "tier rejected" },
            response: { usage: { total_tokens: 14 } },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      };

      const events: AssistantMessageEvent[] = [];
      for await (const ev of h.wrapped.streamSimple(h.model, h.context, opts)) {
        events.push(ev);
      }
      assert.equal(fetchCount, 1);
      assert.equal(events.some((e) => e.type === "error"), true);
      h.catalog.dispose();
    }

    // 5b) B1 (top-level output): HTTP 400 with top-level non-empty `output` + param: "service_tier" must NOT retry
    {
      const h = makeHarness({ desired: "ultrafast", catalogTiers: ["default", "priority", "ultrafast"] });
      let fetchCount = 0;
      const ac = new AbortController();
      h.arm(ac.signal);
      const opts: SimpleStreamOptions = {
        apiKey: h.token,
        sessionId: "sess_1",
        signal: ac.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts as { fetch?: typeof fetch }).fetch = async () => {
        fetchCount += 1;
        return new Response(
          JSON.stringify({
            error: { code: "unsupported_value", param: "service_tier", message: "tier rejected" },
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "partial" }] }],
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      };
      for await (const _ev of h.wrapped.streamSimple(h.model, h.context, opts)) {
        // consume
      }
      assert.equal(fetchCount, 1);
      h.catalog.dispose();
    }

    // 5c) B4 (post-delivery callback error): throwing inside setSessionCap after delivery must NEVER send a second POST
    {
      const token = makeFakeJwt("acct_post_throw");
      const codexBase = builtinProviders().find((p) => p.id === "openai-codex")!;
      const model: Model<Api> = {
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
      } as Model<Api>;
      const regMap = new Map<string, Provider>();
      const pi = {
        registerProvider: (p: Provider) => regMap.set(p.id, p),
        unregisterProvider: (id: string) => regMap.delete(id),
      } as unknown as ExtensionAPI;
      const registry = {
        getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
        isUsingOAuth: () => true,
        getProvider: (id: string) => ({ id, auth: { oauth: { isSubscription: true } } }),
        getProviderAuth: async () => ({ auth: { apiKey: token }, source: "OAuth" }),
        getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: token }),
        getRegisteredProviderConfig: () => undefined,
        getRegisteredNativeProvider: (id: string) => regMap.get(id),
      } as unknown as ModelRegistry;
      const catalog = new CatalogManager({
        isOffline: () => false,
        fetchImpl: async () =>
          new Response(JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["default", "priority", "ultrafast"] }] }), { status: 200 }),
      });
      const controller = new RequestController({
        pi,
        catalog,
        getModelRegistry: () => registry,
        getSelectedModel: () => model,
        getDesired: () => "ultrafast",
        getSessionCap: () => undefined,
        setSessionCap: () => {
          throw new Error("simulated post-delivery state error");
        },
        setExternalOverrideHidden: () => {},
        getEpoch: () => 1,
        builtinProvidersLoader: () => [codexBase],
      });
      controller.ensureInstalledForProvider("openai-codex");
      const wrapped = regMap.get("openai-codex")!;
      let postCount = 0;
      const ac = new AbortController();
      controller.armForegroundTurn({
        epoch: 1,
        provider: "openai-codex",
        api: "openai-codex-responses",
        modelId: "gpt-6.2-sol",
        sessionId: "sess_throw",
        signal: ac.signal,
      });
      const opts: SimpleStreamOptions = {
        apiKey: token,
        sessionId: "sess_throw",
        signal: ac.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts as { fetch?: typeof fetch }).fetch = async () => {
        postCount += 1;
        return makeCompletedSse("resp_post_throw", "delivered once", "priority");
      };
      const doneEvents: AssistantMessageEvent[] = [];
      for await (const ev of wrapped.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] } as unknown as TranscriptContext, opts)) {
        if (ev.type === "done") doneEvents.push(ev);
      }
      assert.equal(postCount, 1);
      assert.equal(doneEvents.length, 1);
      catalog.dispose();
    }

    // 6) S12: 100k context window with 210k chars in system.sections clamps maxTokens to 32768 identically to native Pi
    {
      const observedStreamMaxTokens: number[] = [];
      const token = makeFakeJwt("acct_sections");
      const codexBase = builtinProviders().find((p) => p.id === "openai-codex")!;
      const spyProvider: Provider = {
        ...codexBase,
        stream: (m, c, o) => {
          observedStreamMaxTokens.push((o as { maxTokens?: number } | undefined)?.maxTokens ?? -1);
          return codexBase.stream!(m, c, o);
        },
        streamSimple: (m, c, o) => {
          // Delegate to real streamSimple while capturing resulting stream maxTokens via codexBase
          return codexBase.streamSimple(m, c, o);
        },
      };
      const model: Model<Api> = {
        id: "gpt-6.2-sol",
        name: "GPT-6.2 Sol",
        api: "openai-codex-responses",
        provider: "openai-codex",
        baseUrl: "https://chatgpt.com/backend-api",
        reasoning: true,
        input: ["text"],
        cost: { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100_000,
        maxTokens: 80_000,
      } as Model<Api>;

      const regMap = new Map<string, Provider>();
      const pi = {
        registerProvider: (p: Provider) => regMap.set(p.id, p),
        unregisterProvider: (id: string) => regMap.delete(id),
      } as unknown as ExtensionAPI;
      const registry = {
        getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
        isUsingOAuth: () => true,
        getProvider: (id: string) => ({ id, auth: { oauth: { isSubscription: true } } }),
        getProviderAuth: async () => ({ auth: { apiKey: token }, source: "OAuth" }),
        getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: token }),
        getRegisteredProviderConfig: () => undefined,
        getRegisteredNativeProvider: (id: string) => regMap.get(id),
      } as unknown as ModelRegistry;
      const catalog = new CatalogManager({
        isOffline: () => false,
        fetchImpl: async () =>
          new Response(JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["default", "priority"] }] }), { status: 200 }),
      });
      const controller = new RequestController({
        pi,
        catalog,
        getModelRegistry: () => registry,
        getSelectedModel: () => model,
        getDesired: () => "priority",
        getSessionCap: () => undefined,
        setSessionCap: () => {},
        setExternalOverrideHidden: () => {},
        getEpoch: () => 1,
        builtinProvidersLoader: () => [spyProvider],
      });
      controller.ensureInstalledForProvider("openai-codex");
      const wrapped = regMap.get("openai-codex")!;

      const sectionedContext: TranscriptContext = {
        messages: [
          {
            role: "system",
            content: "base prompt",
            sections: { instructions: "a".repeat(210_000) },
            timestamp: 1,
          },
          { role: "user", content: "hi", timestamp: 2 },
        ],
      } as unknown as TranscriptContext;

      const ac = new AbortController();
      controller.armForegroundTurn({
        epoch: 1,
        provider: "openai-codex",
        api: "openai-codex-responses",
        modelId: "gpt-6.2-sol",
        sessionId: "sess_sections",
        signal: ac.signal,
      });
      const opts: SimpleStreamOptions = {
        apiKey: token,
        sessionId: "sess_sections",
        signal: ac.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts as { fetch?: typeof fetch }).fetch = async () => makeCompletedSse("resp_sec", "ok", "priority");
      for await (const _ev of wrapped.streamSimple(model, sectionedContext, opts)) {
        // consume
      }
      assert.deepEqual(observedStreamMaxTokens, [32_768]);
      catalog.dispose();
    }

    // 7) Turn switches while 400 tier rejection is in flight: delivers terminal error so stream.result() settles (never hangs)
    {
      let epoch = 1;
      const token = makeFakeJwt("acct_epoch_race");
      const codexBase = builtinProviders().find((p) => p.id === "openai-codex")!;
      const model: Model<Api> = {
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
      } as Model<Api>;
      const regMap = new Map<string, Provider>();
      const pi = {
        registerProvider: (p: Provider) => regMap.set(p.id, p),
        unregisterProvider: (id: string) => regMap.delete(id),
      } as unknown as ExtensionAPI;
      const registry = {
        getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
        isUsingOAuth: () => true,
        getProvider: (id: string) => ({ id, auth: { oauth: { isSubscription: true } } }),
        getProviderAuth: async () => ({ auth: { apiKey: token }, source: "OAuth" }),
        getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: token }),
        getRegisteredProviderConfig: () => undefined,
        getRegisteredNativeProvider: (id: string) => regMap.get(id),
      } as unknown as ModelRegistry;
      const catalog = new CatalogManager({
        isOffline: () => false,
        fetchImpl: async () =>
          new Response(JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["default", "priority", "ultrafast"] }] }), { status: 200 }),
      });
      const controller = new RequestController({
        pi,
        catalog,
        getModelRegistry: () => registry,
        getSelectedModel: () => model,
        getDesired: () => "ultrafast",
        getSessionCap: () => undefined,
        setSessionCap: () => {},
        setExternalOverrideHidden: () => {},
        getEpoch: () => epoch,
        builtinProvidersLoader: () => [codexBase],
      });
      controller.ensureInstalledForProvider("openai-codex");
      const wrapped = regMap.get("openai-codex")!;

      const ac = new AbortController();
      controller.armForegroundTurn({
        epoch: 1,
        provider: "openai-codex",
        api: "openai-codex-responses",
        modelId: "gpt-6.2-sol",
        sessionId: "sess_epoch",
        signal: ac.signal,
      });
      let postCount = 0;
      const opts: SimpleStreamOptions = {
        apiKey: token,
        sessionId: "sess_epoch",
        signal: ac.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts as { fetch?: typeof fetch }).fetch = async () => {
        postCount += 1;
        // Simulate model/session switch while the first request is in flight
        epoch = 2;
        return new Response(
          JSON.stringify({
            error: { code: "unsupported_value", param: "service_tier", message: "ultrafast not allowed" },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      };
      const stream = wrapped.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] } as unknown as TranscriptContext, opts);
      const events: AssistantMessageEvent[] = [];
      for await (const ev of stream) {
        events.push(ev);
      }
      const result = await stream.result();
      assert.equal(postCount, 1);
      assert.equal(events.some((e) => e.type === "error"), true);
      assert.equal(result.role, "assistant");
      catalog.dispose();
    }
  });

  test("caps foreground cold catalog wait to FOREGROUND_COLD_WAIT_MS without aborting slow fetches and propagates Esc abort", async () => {
    vi.useFakeTimers();
    try {
      let currentNow = 30_000;
      const store = new CatalogSnapshotStore({ now: () => currentNow });
      const token = makeFakeJwt("acct_fg_budget");
      const codexBase = builtinProviders().find((p) => p.id === "openai-codex")!;
      const model: Model<Api> = {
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
      } as Model<Api>;

      const regMap = new Map<string, Provider>();
      const pi = {
        registerProvider: (p: Provider) => regMap.set(p.id, p),
        unregisterProvider: (id: string) => regMap.delete(id),
      } as unknown as ExtensionAPI;
      const registry = {
        getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
        isUsingOAuth: () => true,
        getProvider: (id: string) => ({ id, auth: { oauth: { isSubscription: true } } }),
        getProviderAuth: async () => ({ auth: { apiKey: token }, source: "OAuth" }),
        getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: token }),
        getRegisteredProviderConfig: () => undefined,
        getRegisteredNativeProvider: (id: string) => regMap.get(id),
      } as unknown as ModelRegistry;

      let catalogDelayMs = 3_500;
      let catalogCalls = 0;
      let catalogAborts = 0;
      const catalog = new CatalogManager({
        store,
        isOffline: () => false,
        fetchImpl: (_url, init) =>
          new Promise<Response>((resolve, reject) => {
            catalogCalls += 1;
            const timer = setTimeout(() => {
              resolve(
                new Response(
                  JSON.stringify({ models: [{ slug: "gpt-6.2-sol", service_tiers: ["default", "priority", "ultrafast"] }] }),
                  { status: 200 },
                ),
              );
            }, catalogDelayMs);
            init?.signal?.addEventListener(
              "abort",
              () => {
                catalogAborts += 1;
                clearTimeout(timer);
                reject(init.signal?.reason ?? new Error("aborted"));
              },
              { once: true },
            );
          }),
      });

      const controller = new RequestController({
        pi,
        catalog,
        getModelRegistry: () => registry,
        getSelectedModel: () => model,
        getDesired: () => "ultrafast",
        getSessionCap: () => undefined,
        setSessionCap: () => {},
        setExternalOverrideHidden: () => {},
        getEpoch: () => 1,
        builtinProvidersLoader: () => [codexBase],
      });
      controller.ensureInstalledForProvider("openai-codex");
      const wrapped = regMap.get("openai-codex")!;
      const context = {
        systemPrompt: [{ type: "text", text: "Be concise." }],
        messages: [{ role: "user", content: "hi", timestamp: 1 }],
      } as unknown as TranscriptContext;

      // 1) Turn 1 waits at most FOREGROUND_COLD_WAIT_MS (2s) on a 3.5s catalog fetch, sends Standard, and leaves fetch alive.
      const sentBodies: Array<Record<string, unknown>> = [];
      const ac1 = new AbortController();
      controller.armForegroundTurn({
        epoch: 1,
        provider: "openai-codex",
        api: "openai-codex-responses",
        modelId: "gpt-6.2-sol",
        sessionId: "sess_budget",
        signal: ac1.signal,
      });
      const opts1: SimpleStreamOptions = {
        apiKey: token,
        sessionId: "sess_budget",
        signal: ac1.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts1 as { fetch?: typeof fetch }).fetch = async (_url, init) => {
        sentBodies.push(decodeRequestBody(init));
        return makeCompletedSse("resp_t1", "ok1", "default");
      };

      const stream1 = wrapped.streamSimple(model, context, opts1);
      const consume1 = (async () => {
        for await (const _ev of stream1) {
          // consume
        }
      })();
      currentNow += FOREGROUND_COLD_WAIT_MS;
      await vi.advanceTimersByTimeAsync(FOREGROUND_COLD_WAIT_MS);
      await consume1;
      assert.equal(sentBodies.length, 1);
      assert.equal(Object.hasOwn(sentBodies[0]!, "service_tier"), false);
      assert.equal(catalogCalls, 1);
      assert.equal(catalogAborts, 0);

      // 1.5s later the shared catalog fetch finishes; Turn 2 accelerates immediately with 0 extra catalog GET.
      currentNow += 1_500;
      await vi.advanceTimersByTimeAsync(1_500);
      const ac2 = new AbortController();
      controller.armForegroundTurn({
        epoch: 1,
        provider: "openai-codex",
        api: "openai-codex-responses",
        modelId: "gpt-6.2-sol",
        sessionId: "sess_budget",
        signal: ac2.signal,
      });
      const opts2: SimpleStreamOptions = {
        apiKey: token,
        sessionId: "sess_budget",
        signal: ac2.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts2 as { fetch?: typeof fetch }).fetch = async (_url, init) => {
        sentBodies.push(decodeRequestBody(init));
        return makeCompletedSse("resp_t2", "ok2", "ultrafast");
      };
      for await (const _ev of wrapped.streamSimple(model, context, opts2)) {
        // consume
      }
      assert.equal(sentBodies.length, 2);
      assert.equal(sentBodies[1]!.service_tier, "ultrafast");
      assert.equal(catalogCalls, 1);

      // 2) Turn started 500ms after a 2.3s background fetch catches the result within 2s and accelerates Turn 1.
      store.clear();
      catalogDelayMs = 2_300;
      const route = (await catalog.resolveRoute(model, registry))!;
      void catalog.lookupCatalog(route, { mode: "background" });
      currentNow += 500;
      await vi.advanceTimersByTimeAsync(500);

      const ac3 = new AbortController();
      controller.armForegroundTurn({
        epoch: 1,
        provider: "openai-codex",
        api: "openai-codex-responses",
        modelId: "gpt-6.2-sol",
        sessionId: "sess_catch",
        signal: ac3.signal,
      });
      const opts3: SimpleStreamOptions = {
        apiKey: token,
        sessionId: "sess_catch",
        signal: ac3.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      (opts3 as { fetch?: typeof fetch }).fetch = async (_url, init) => {
        sentBodies.push(decodeRequestBody(init));
        return makeCompletedSse("resp_t3", "ok3", "ultrafast");
      };
      const stream3 = wrapped.streamSimple(model, context, opts3);
      const consume3 = (async () => {
        for await (const _ev of stream3) {
          // consume
        }
      })();
      currentNow += 1_800;
      await vi.advanceTimersByTimeAsync(1_800);
      await consume3;
      assert.equal(sentBodies[2]!.service_tier, "ultrafast");
      assert.equal(catalogCalls, 2);

      // 3) User Esc abort during cold catalog wait wakes immediately, forwards the aborted signal to base provider, and keeps fetch alive.
      store.clear();
      catalogDelayMs = 3_500;
      let baseReceivedAbortedSignal = false;
      const spyBase: Provider = {
        ...codexBase,
        streamSimple: (m, ctx, opts) => {
          baseReceivedAbortedSignal = opts?.signal?.aborted === true;
          return codexBase.streamSimple(m, ctx, opts);
        },
      };
      regMap.clear();
      const controllerEsc = new RequestController({
        pi,
        catalog,
        getModelRegistry: () => registry,
        getSelectedModel: () => model,
        getDesired: () => "ultrafast",
        getSessionCap: () => undefined,
        setSessionCap: () => {},
        setExternalOverrideHidden: () => {},
        getEpoch: () => 1,
        builtinProvidersLoader: () => [spyBase],
      });
      controllerEsc.ensureInstalledForProvider("openai-codex");
      const wrappedEsc = regMap.get("openai-codex")!;

      const acEsc = new AbortController();
      controllerEsc.armForegroundTurn({
        epoch: 1,
        provider: "openai-codex",
        api: "openai-codex-responses",
        modelId: "gpt-6.2-sol",
        sessionId: "sess_esc",
        signal: acEsc.signal,
      });
      const optsEsc: SimpleStreamOptions = {
        apiKey: token,
        sessionId: "sess_esc",
        signal: acEsc.signal,
        transport: "sse",
        maxRetries: 0,
        onPayload: async (p) => p,
      };
      const streamEsc = wrappedEsc.streamSimple(model, context, optsEsc);
      const consumeEsc = (async () => {
        for await (const _ev of streamEsc) {
          // consume
        }
      })();
      currentNow += 300;
      await vi.advanceTimersByTimeAsync(300);
      acEsc.abort();
      await consumeEsc;
      assert.equal(baseReceivedAbortedSignal, true);
      assert.equal(catalogAborts, 0);

      // Shared fetch still completes cleanly 3.2s later.
      currentNow += 3_200;
      await vi.advanceTimersByTimeAsync(3_200);
      assert.deepEqual(catalog.getConfirmedTiers(route.partitionKey, "gpt-6.2-sol"), ["default", "priority", "ultrafast"]);

      catalog.dispose();
      assert.equal(vi.getTimerCount(), 0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("preserves Pi 1.11 native Provider capability fields and stream references when wrapping openai and openai-codex", () => {
    const builtins = builtinProviders();
    const registered = new Map<string, Provider>();
    const pi = {
      registerProvider: (provider: Provider) => {
        registered.set(provider.id, provider);
      },
      unregisterProvider: (id: string) => {
        registered.delete(id);
      },
    } as unknown as ExtensionAPI;
    const registry = {
      getRegisteredProviderConfig: () => undefined,
      getRegisteredNativeProvider: (id: string) => registered.get(id),
    } as unknown as ModelRegistry;
    const catalog = new CatalogManager({ isOffline: () => true });
    const controller = new RequestController({
      pi,
      catalog,
      getModelRegistry: () => registry,
      getSelectedModel: () => undefined,
      getDesired: () => "priority",
      getSessionCap: () => undefined,
      setSessionCap: () => {},
      setExternalOverrideHidden: () => {},
      getEpoch: () => 1,
      builtinProvidersLoader: () => builtins,
    });
    try {
      for (const providerId of ["openai", "openai-codex"] as const) {
        const nativeProvider = builtins.find((p) => p.id === providerId)!;
        assert.ok(nativeProvider);
        controller.ensureInstalledForProvider(providerId);
        const wrapped = registered.get(providerId)!;
        assert.ok(wrapped);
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
      }
    } finally {
      catalog.dispose();
    }
  });
});
