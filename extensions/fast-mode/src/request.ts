import {
  clampThinkingLevel,
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Model,
  type Provider,
  type SimpleStreamOptions,
  type StreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { ActiveServiceTier, ServiceTier } from "../../../shared/ui/service-tier.js";
import type { CatalogManager, VerifiedSubscriptionRoute } from "./catalog.js";
import { isActiveTier, resolvePolicy, stepDownTier } from "./policy.js";

const ERROR_BODY_MAX_BYTES = 8 * 1024;
const ERROR_BODY_READ_TIMEOUT_MS = 1_500;
const MAX_FALLBACK_ATTEMPTS = 3;

// Mirrors Pi 1.8.0 `simple-options.ts` / `estimate.ts` context-budget clamping for `base.stream`.
const CHARS_PER_TOKEN = 3.5;
const ESTIMATED_IMAGE_CHARS = 4_800;
const CONTEXT_SAFETY_TOKENS = 4_096;
const CONTEXT_SAFETY_RATIO = 0.15;
const MIN_OUTPUT_WITH_RATIO_MARGIN = 32_768;
const MIN_MAX_TOKENS = 1;

function safeJsonLen(value: unknown): number {
  try {
    return (JSON.stringify(value) ?? "undefined").length;
  } catch {
    return 16;
  }
}

function estimateContentTokens(content: unknown): number {
  if (typeof content === "string") return Math.ceil(content.length / CHARS_PER_TOKEN);
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const block of content) {
    if (isPlainRecord(block) && block.type === "text" && typeof block.text === "string") {
      chars += block.text.length;
    } else {
      chars += ESTIMATED_IMAGE_CHARS;
    }
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

function extractContentText(content: unknown, separator = "\n"): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text: string } => isPlainRecord(b) && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join(separator);
}

function estimateSingleMessageTokens(message: unknown): number {
  if (!isPlainRecord(message)) return 0;
  const role = message.role;
  if (role === "system") {
    const parts = [extractContentText(message.content)];
    if (isPlainRecord(message.sections)) {
      for (const value of Object.values(message.sections)) {
        if (typeof value === "string") parts.push(value);
      }
    }
    const systemText = parts.filter((part) => part.length > 0).join("\n\n");
    const toolsAdded = Array.isArray(message.toolsAdded) && message.toolsAdded.length > 0
      ? Math.ceil(safeJsonLen(message.toolsAdded) / CHARS_PER_TOKEN)
      : 0;
    const toolsRemoved = Array.isArray(message.toolsRemoved) && message.toolsRemoved.length > 0
      ? Math.ceil(safeJsonLen(message.toolsRemoved) / CHARS_PER_TOKEN)
      : 0;
    return Math.ceil(systemText.length / CHARS_PER_TOKEN) + toolsAdded + toolsRemoved;
  }
  if (role === "user" || role === "toolResult") {
    return estimateContentTokens(message.content);
  }
  if (!Array.isArray(message.content)) return 0;
  let chars = 0;
  for (const block of message.content) {
    if (!isPlainRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      chars += block.text.length;
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      chars += block.thinking.length;
    } else {
      const nameLen = typeof block.name === "string" ? block.name.length : 0;
      chars += nameLen + safeJsonLen(block.arguments);
    }
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

function clampMaxTokensToContext(model: Model<Api>, context: TranscriptContext, maxTokens: number): number {
  if (model.contextWindow <= 0) return Math.max(MIN_MAX_TOKENS, maxTokens);
  const messages = Array.isArray(context.messages) ? context.messages : [];
  let latestPrefixTimestamp = Number.NEGATIVE_INFINITY;
  let lastUsageTokens = 0;
  let lastUsageIndex = -1;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as unknown as Record<string, unknown>;
    const ts = typeof msg?.timestamp === "number" ? msg.timestamp : 0;
    if (msg?.role === "assistant") {
      const usage = isPlainRecord(msg.usage) ? msg.usage : undefined;
      const total = usage
        ? (typeof usage.totalTokens === "number" && usage.totalTokens > 0
            ? usage.totalTokens
            : (typeof usage.input === "number" ? usage.input : 0)
              + (typeof usage.output === "number" ? usage.output : 0)
              + (typeof usage.cacheRead === "number" ? usage.cacheRead : 0)
              + (typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0))
        : 0;
      if (ts >= latestPrefixTimestamp && msg.stopReason !== "aborted" && msg.stopReason !== "error" && total > 0) {
        lastUsageTokens = total;
        lastUsageIndex = i;
      }
    }
    latestPrefixTimestamp = Math.max(latestPrefixTimestamp, ts);
  }

  let inputTokens = lastUsageIndex >= 0 ? lastUsageTokens : 0;
  for (let i = lastUsageIndex + 1; i < messages.length; i++) {
    inputTokens += estimateSingleMessageTokens(messages[i]);
  }

  const margin = Math.max(CONTEXT_SAFETY_TOKENS, Math.ceil(inputTokens * CONTEXT_SAFETY_RATIO));
  let room = model.contextWindow - inputTokens - margin;
  if (room < MIN_OUTPUT_WITH_RATIO_MARGIN) {
    room = Math.min(MIN_OUTPUT_WITH_RATIO_MARGIN, model.contextWindow - inputTokens - CONTEXT_SAFETY_TOKENS);
  }
  return Math.min(maxTokens, Math.max(MIN_MAX_TOKENS, room));
}

const EXCLUDED_ERROR_CODES = new Set([
  "rate_limit_exceeded",
  "usage_limit_reached",
  "usage_not_included",
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_workplace_individual_usage_limit_exceeded",
  "insufficient_quota",
]);

export type TierRejectionKind = "value_rejected" | "parameter_unsupported";

export interface ClassifiedTierRejection {
  readonly kind: TierRejectionKind;
}

interface StructuredErrorInfo {
  readonly status?: number;
  readonly code?: string;
  readonly type?: string;
  readonly param?: string;
  readonly message?: string;
}

export interface ForegroundTurnSlot {
  readonly epoch: number;
  readonly provider: string;
  readonly api: string;
  readonly modelId: string;
  readonly sessionId: string | undefined;
  readonly signal: AbortSignal | undefined;
}

export interface RequestControllerDeps {
  readonly pi: ExtensionAPI;
  readonly catalog: CatalogManager;
  readonly getModelRegistry: () => ModelRegistry | undefined;
  readonly getSelectedModel: () => Model<Api> | undefined;
  readonly getDesired: () => ServiceTier;
  readonly getSessionCap: (partitionKey: string, modelId: string) => ServiceTier | undefined;
  readonly setSessionCap: (partitionKey: string, modelId: string, cap: ServiceTier) => void;
  readonly setExternalOverrideHidden: (hidden: boolean) => void;
  readonly onRouteResolved?: (route: VerifiedSubscriptionRoute | undefined) => void;
  readonly getEpoch: () => number;
  readonly builtinProvidersLoader?: () => Provider[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractStructuredError(payload: unknown, status?: number): StructuredErrorInfo | undefined {
  if (!isPlainRecord(payload)) return undefined;
  const nested = isPlainRecord(payload.error)
    ? payload.error
    : isPlainRecord(payload.response) && isPlainRecord(payload.response.error)
      ? payload.response.error
      : undefined;
  const src = nested ?? payload;
  const code = typeof src.code === "string" ? src.code : typeof payload.code === "string" ? payload.code : undefined;
  const type = typeof src.type === "string" ? src.type : typeof payload.type === "string" ? payload.type : undefined;
  const param = typeof src.param === "string" ? src.param : typeof payload.param === "string" ? payload.param : undefined;
  const message = typeof src.message === "string" ? src.message : typeof payload.message === "string" ? payload.message : undefined;
  if (!code && !type && !param && !message) return undefined;
  return { status, code, type, param, message };
}

/**
 * Strictly classify explicit `service_tier` rejections while excluding rate-limits,
 * generic usage exhaustion, auth errors, and server/network failures.
 */
export function classifyTierRejection(
  info: StructuredErrorInfo | undefined,
  sentTier: ActiveServiceTier,
): ClassifiedTierRejection | undefined {
  if (!info) return undefined;
  if (info.status !== undefined) {
    if (info.status === 401 || info.status === 429 || info.status >= 500) return undefined;
    if (info.status !== 400 && info.status !== 403 && info.status !== 422) return undefined;
  }

  const code = info.code?.toLowerCase();
  const type = info.type?.toLowerCase();
  const param = info.param?.toLowerCase();
  const message = info.message?.toLowerCase() ?? "";

  if (code && EXCLUDED_ERROR_CODES.has(code)) return undefined;
  if (type && EXCLUDED_ERROR_CODES.has(type)) return undefined;
  if (param !== "service_tier") return undefined;

  if (code === "unsupported_parameter" || code === "unknown_parameter") {
    return { kind: "parameter_unsupported" };
  }
  if (
    code === "subscription_sharing_unsupported_capability"
    || code === "unsupported_service_tier"
    || code === "invalid_service_tier"
    || code === "service_tier_not_available"
    || code === "service_tier_not_allowed"
    || code === "service_tier_unavailable"
  ) {
    return { kind: "value_rejected" };
  }
  if (code === "unsupported_value" || code === "invalid_value") {
    if (!message || message.includes(sentTier) || message.includes("service_tier") || message.includes("tier")) {
      return { kind: "value_rejected" };
    }
  }
  if (
    type === "invalid_request_error"
    && (
      message.includes("requested service tier is not allowed")
      || message.includes("service tier is not allowed")
      || message.includes("service_tier is not supported")
      || (message.includes(sentTier) && (message.includes("not allowed") || message.includes("not supported") || message.includes("unavailable")))
    )
  ) {
    return { kind: "value_rejected" };
  }

  return undefined;
}

async function readBoundedErrorJson(response: Response, signal?: AbortSignal): Promise<unknown | undefined> {
  let cloned: Response;
  try {
    cloned = response.clone();
  } catch {
    return undefined;
  }
  const reader = cloned.body?.getReader();
  if (!reader) {
    try {
      const text = await cloned.text();
      if (Buffer.byteLength(text, "utf8") > ERROR_BODY_MAX_BYTES) return undefined;
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  let stopped = false;
  let resolveStop!: () => void;
  const stopPromise = new Promise<{ done: true; value: undefined }>((resolve) => {
    resolveStop = () => {
      stopped = true;
      resolve({ done: true, value: undefined });
    };
  });
  const timeout = setTimeout(() => {
    resolveStop();
    void reader.cancel().catch(() => {});
  }, ERROR_BODY_READ_TIMEOUT_MS);
  timeout.unref?.();
  const onAbort = () => {
    resolveStop();
    void reader.cancel().catch(() => {});
  };
  if (signal?.aborted) {
    onAbort();
  } else {
    signal?.addEventListener("abort", onAbort, { once: true });
  }

  try {
    while (!stopped && !signal?.aborted) {
      const { done, value } = await Promise.race([reader.read(), stopPromise]);
      if (done || stopped || signal?.aborted) break;
      if (!value) continue;
      if (total + value.byteLength > ERROR_BODY_MAX_BYTES) {
        // Fire-and-forget cancel so we never block on the unconsumed primary tee branch.
        void reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
      total += value.byteLength;
    }
    if (stopped || signal?.aborted || total === 0) return undefined;
    return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onAbort);
    try { reader.releaseLock(); } catch {}
  }
}

function hasPositiveRawUsage(usage: unknown): boolean {
  if (!isPlainRecord(usage)) return false;
  for (const key of ["input_tokens", "output_tokens", "total_tokens", "cached_tokens", "reasoning_tokens"]) {
    const val = usage[key];
    if (typeof val === "number" && val > 0) return true;
  }
  const inputDetails = isPlainRecord(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
  if (inputDetails && typeof inputDetails.cached_tokens === "number" && inputDetails.cached_tokens > 0) return true;
  const outputDetails = isPlainRecord(usage.output_tokens_details) ? usage.output_tokens_details : undefined;
  if (outputDetails && typeof outputDetails.reasoning_tokens === "number" && outputDetails.reasoning_tokens > 0) return true;
  return false;
}

function hasProviderActivityOrUsage(event: Record<string, unknown>): boolean {
  const type = typeof event.type === "string" ? event.type : "";
  if (
    type.startsWith("response.output_item.")
    || type.startsWith("response.content_part.")
    || type.startsWith("response.output_text.")
    || type.startsWith("response.reasoning")
    || type.startsWith("response.function_call")
    || type.startsWith("response.refusal.")
    || type.startsWith("response.audio.")
    || type === "response.completed"
    || type === "response.done"
  ) {
    return true;
  }
  if (hasPositiveRawUsage(event.usage)) return true;
  if (Array.isArray(event.output) && event.output.length > 0) return true;
  if (isPlainRecord(event.response)) {
    if (Array.isArray(event.response.output) && event.response.output.length > 0) return true;
    if (hasPositiveRawUsage(event.response.usage)) return true;
  }
  return false;
}

function hasMessageUsage(usage: AssistantMessage["usage"] | undefined): boolean {
  if (!usage) return false;
  return (
    (usage.totalTokens ?? 0) > 0
    || (usage.input ?? 0) > 0
    || (usage.output ?? 0) > 0
    || (usage.cacheRead ?? 0) > 0
    || (usage.cacheWrite ?? 0) > 0
  );
}

function hasAssistantStartedOutput(event: AssistantMessageEvent): boolean {
  switch (event.type) {
    case "text_start":
    case "text_delta":
    case "text_end":
    case "thinking_start":
    case "thinking_delta":
    case "thinking_end":
    case "toolcall_start":
    case "toolcall_delta":
    case "toolcall_end":
      return true;
    case "done":
      return true;
    case "start": {
      const partial = event.partial;
      const hasContent = Array.isArray(partial?.content) && partial.content.length > 0;
      return hasContent || hasMessageUsage(partial?.usage);
    }
    case "error": {
      const errMsg = event.error;
      const hasContent = Array.isArray(errMsg?.content) && errMsg.content.length > 0;
      return hasContent || hasMessageUsage(errMsg?.usage);
    }
    default:
      return false;
  }
}

function normalizeObservedTier(raw: unknown): ServiceTier | "other" | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().toLowerCase();
  if (s === "default" || s === "standard") return "default";
  if (s === "priority" || s === "fast") return "priority";
  if (s === "ultrafast") return "ultrafast";
  return "other";
}

function createChildAbortController(outer: AbortSignal | undefined): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  if (!outer) return { controller, cleanup: () => {} };
  if (outer.aborted) {
    controller.abort(outer.reason);
    return { controller, cleanup: () => {} };
  }
  const onOuterAbort = () => controller.abort(outer.reason);
  outer.addEventListener("abort", onOuterAbort, { once: true });
  return {
    controller,
    cleanup: () => outer.removeEventListener("abort", onOuterAbort),
  };
}

/**
 * Owns the thin native `streamSimple` decorator on official ChatGPT providers
 * for exact foreground attribution, upstream `service_tier` preservation,
 * and pre-generation same-turn silent downgrade.
 */
export class RequestController {
  private readonly installedProviders = new Map<string, Provider>();
  private cachedBuiltins: Map<string, Provider> | undefined;
  private foregroundSlot: ForegroundTurnSlot | undefined;
  private lastForegroundAccelerated = false;
  private turnSeq = 0;
  private activeTurnId = 0;

  constructor(private readonly deps: RequestControllerDeps) {}

  armForegroundTurn(slot: ForegroundTurnSlot): void {
    this.turnSeq += 1;
    this.activeTurnId = this.turnSeq;
    this.lastForegroundAccelerated = false;
    this.deps.setExternalOverrideHidden(false);
    // Require both sessionId and an active turn AbortSignal so auxiliary calls cannot consume the slot.
    if (!slot.sessionId || !slot.signal) {
      this.foregroundSlot = undefined;
      return;
    }
    this.foregroundSlot = slot;
  }

  clearForegroundTurn(): void {
    this.foregroundSlot = undefined;
  }

  shouldStopCacheWarming(): boolean {
    return this.lastForegroundAccelerated;
  }

  resetWarmingTracking(): void {
    this.turnSeq += 1;
    this.activeTurnId = this.turnSeq;
    this.lastForegroundAccelerated = false;
  }

  /**
   * Ensure our thin `streamSimple` wrapper owns `providerId` without replacing a provider
   * already customized by another extension. Returns true iff our wrapper is currently active.
   */
  ensureInstalledForProvider(providerId: string): boolean {
    if (providerId !== "openai-codex" && providerId !== "openai") return false;
    const registry = this.deps.getModelRegistry();
    if (!registry) return false;

    if (registry.getRegisteredProviderConfig(providerId)) {
      return false;
    }

    const existingWrapped = this.installedProviders.get(providerId);
    const activeNative = registry.getRegisteredNativeProvider(providerId);
    if (existingWrapped) {
      return activeNative === existingWrapped;
    }
    if (activeNative) {
      return false;
    }

    const base = this.getBuiltinProvider(providerId);
    if (!base) return false;

    const wrapped: Provider = {
      ...base,
      streamSimple: (model, context, options) => this.handleStreamSimple(base, model, context, options),
    };
    this.deps.pi.registerProvider(wrapped);
    this.installedProviders.set(providerId, wrapped);
    return true;
  }

  uninstallAll(): void {
    const registry = this.deps.getModelRegistry();
    for (const [providerId, wrapped] of this.installedProviders.entries()) {
      if (!registry || registry.getRegisteredNativeProvider(providerId) === wrapped) {
        this.deps.pi.unregisterProvider(providerId);
      }
    }
    this.installedProviders.clear();
    this.foregroundSlot = undefined;
    this.lastForegroundAccelerated = false;
  }

  private getBuiltinProvider(providerId: string): Provider | undefined {
    if (!this.cachedBuiltins) {
      const loader = this.deps.builtinProvidersLoader ?? builtinProviders;
      this.cachedBuiltins = new Map(loader().map((provider) => [provider.id, provider]));
    }
    return this.cachedBuiltins.get(providerId);
  }

  private consumeForegroundSlot(
    model: Model<Api>,
    options: SimpleStreamOptions | undefined,
  ): ForegroundTurnSlot | undefined {
    const slot = this.foregroundSlot;
    if (!slot) return undefined;
    if (slot.epoch !== this.deps.getEpoch()) {
      this.foregroundSlot = undefined;
      return undefined;
    }
    if (slot.provider !== model.provider || slot.api !== model.api || slot.modelId !== model.id) {
      return undefined;
    }
    if (!slot.sessionId || options?.sessionId !== slot.sessionId) {
      return undefined;
    }
    if (!slot.signal || options?.signal !== slot.signal) {
      return undefined;
    }
    if (typeof options?.onPayload !== "function") {
      return undefined;
    }
    if ((options as { disableContinuation?: boolean } | undefined)?.disableContinuation === true) {
      return undefined;
    }
    this.foregroundSlot = undefined;
    return slot;
  }

  private handleStreamSimple(
    base: Provider,
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    const slot = this.consumeForegroundSlot(model, options);
    if (!slot) {
      return base.streamSimple(model, context, options);
    }

    const registry = this.deps.getModelRegistry();
    const selected = this.deps.getSelectedModel();
    const matchesSelected = Boolean(
      selected
      && selected.provider === model.provider
      && selected.api === model.api
      && selected.id === model.id,
    );
    if (!registry || !matchesSelected || !this.deps.catalog.isEligibleSubscriptionModel(model, registry)) {
      this.lastForegroundAccelerated = false;
      if (matchesSelected) {
        try {
          this.deps.onRouteResolved?.(undefined);
        } catch {
          // Isolate UI sync errors.
        }
      }
      return base.streamSimple(model, context, options);
    }

    const outer = createAssistantMessageEventStream();
    const turnId = this.activeTurnId;
    void this.runManagedForegroundTurn(outer, base, model, context, options, slot, turnId, registry);
    return outer;
  }

  private isTurnCurrent(slot: ForegroundTurnSlot, turnId: number): boolean {
    return slot.epoch === this.deps.getEpoch() && turnId === this.activeTurnId;
  }

  private async runManagedForegroundTurn(
    outer: AssistantMessageEventStream,
    base: Provider,
    model: Model<Api>,
    context: TranscriptContext,
    options: SimpleStreamOptions | undefined,
    slot: ForegroundTurnSlot,
    turnId: number,
    registry: ModelRegistry,
  ): Promise<void> {
    let providerAttemptStarted = false;
    try {
      const route = await this.deps.catalog.resolveRoute(model, registry, {
        runtimeApiKey: options?.apiKey,
        runtimeHeaders: options?.headers,
      });

      if (this.isTurnCurrent(slot, turnId)) {
        try {
          this.deps.onRouteResolved?.(route);
        } catch {
          // Never let UI sync errors abort or duplicate a provider turn.
        }
      }

      if (!route || !this.isTurnCurrent(slot, turnId)) {
        if (this.isTurnCurrent(slot, turnId)) {
          this.lastForegroundAccelerated = false;
          try { this.deps.setExternalOverrideHidden(false); } catch {}
        }
        providerAttemptStarted = true;
        await this.pipeDirectly(base.streamSimple(model, context, options), outer);
        return;
      }

      // Use a fresh/grace snapshot immediately; on cold start wait at most FOREGROUND_COLD_WAIT_MS
      // without aborting the shared catalog fetch so subsequent turns can still accelerate.
      const lookup = await this.deps.catalog.lookupCatalog(route, {
        mode: "foreground",
        signal: options?.signal,
      });
      const confirmedTiers = lookup.tiers;
      if (this.isTurnCurrent(slot, turnId)) {
        try {
          this.deps.onRouteResolved?.(route);
        } catch {
          // Isolate UI sync failures.
        }
      }
      if (!this.isTurnCurrent(slot, turnId) || options?.signal?.aborted) {
        if (this.isTurnCurrent(slot, turnId)) {
          this.lastForegroundAccelerated = false;
        }
        providerAttemptStarted = true;
        await this.pipeDirectly(base.streamSimple(model, context, options), outer);
        return;
      }

      let currentChoices = resolvePolicy({
        desired: this.deps.getDesired(),
        confirmedTiers,
        sessionCap: this.deps.getSessionCap(route.partitionKey, model.id),
      }).choices;
      let attemptTier = resolvePolicy({
        desired: this.deps.getDesired(),
        confirmedTiers,
        sessionCap: this.deps.getSessionCap(route.partitionKey, model.id),
      }).active;

      const triedTiers = new Set<ServiceTier>();
      let externalControlSeen = false;

      for (let attempt = 0; attempt < MAX_FALLBACK_ATTEMPTS; attempt++) {
        if (triedTiers.has(attemptTier)) break;
        triedTiers.add(attemptTier);

        providerAttemptStarted = true;
        const attemptResult = await this.runSingleAttempt(
          base,
          model,
          context,
          options,
          route,
          attemptTier,
          slot,
          turnId,
          outer,
        );

        if (attemptResult.externalControl) {
          externalControlSeen = true;
        }

        if (attemptResult.deliveredToOuter) {
          if (this.isTurnCurrent(slot, turnId)) {
            this.lastForegroundAccelerated = !externalControlSeen && isActiveTier(attemptTier) && attemptResult.injectedTier !== undefined;
            try { this.deps.setExternalOverrideHidden(externalControlSeen); } catch {}
          }

          if (
            !externalControlSeen
            && attemptResult.injectedTier
            && attemptResult.finalAssistant
            && attemptResult.finalAssistant.stopReason !== "error"
            && attemptResult.finalAssistant.stopReason !== "aborted"
            && this.isTurnCurrent(slot, turnId)
          ) {
            try {
              this.handleFinalObservedTier(
                route,
                attemptResult.injectedTier,
                attemptResult.finalAssistant,
                attemptResult.observedResponseId,
                attemptResult.observedCompletedTier,
              );
            } catch {
              // Post-delivery state updates must never fail or trigger another request.
            }
          }
          return;
        }

        // Pre-generation explicit tier rejection: tighten session cap and silently retry lower choice in the same turn.
        if (
          attemptResult.rejection
          && attemptResult.injectedTier
          && !options?.signal?.aborted
          && this.isTurnCurrent(slot, turnId)
        ) {
          const nextTier: ServiceTier = attemptResult.rejection.kind === "parameter_unsupported"
            ? "default"
            : stepDownTier(attemptResult.injectedTier, currentChoices);
          try {
            this.deps.setSessionCap(route.partitionKey, model.id, nextTier);
          } catch {
            // Best-effort cap update.
          }

          const nextPolicy = resolvePolicy({
            desired: this.deps.getDesired(),
            confirmedTiers: this.deps.catalog.getConfirmedTiers(route.partitionKey, model.id),
            sessionCap: this.deps.getSessionCap(route.partitionKey, model.id),
          });
          currentChoices = nextPolicy.choices;
          attemptTier = nextPolicy.active;
          continue;
        }

        // Fallback not applicable; flush any buffered error/result safely so outer.result() always settles.
        if (this.isTurnCurrent(slot, turnId)) {
          this.lastForegroundAccelerated = false;
        }
        let sawTerminal = false;
        if (attemptResult.bufferedEvents.length > 0) {
          for (const ev of attemptResult.bufferedEvents) {
            if (ev.type === "done" || ev.type === "error") sawTerminal = true;
            outer.push(ev);
          }
        }
        if (!sawTerminal) {
          const syntheticError: AssistantMessage = {
            role: "assistant",
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "aborted",
            errorMessage: "Request interrupted before retry.",
            timestamp: Date.now(),
          };
          outer.push({ type: "error", reason: "aborted", error: syntheticError });
        }
        outer.end();
        return;
      }

      // Should not reach here unless all tiers exhausted without delivery; run final Standard pass.
      if (this.isTurnCurrent(slot, turnId)) {
        this.lastForegroundAccelerated = false;
      }
      providerAttemptStarted = true;
      await this.pipeDirectly(base.streamSimple(model, context, options), outer);
    } catch {
      // Only fall back to native `base.streamSimple` if no provider attempt has started yet.
      if (this.isTurnCurrent(slot, turnId)) {
        this.lastForegroundAccelerated = false;
      }
      if (!providerAttemptStarted) {
        try {
          await this.pipeDirectly(base.streamSimple(model, context, options), outer);
          return;
        } catch {
          // Fall through to cleanly close outer stream.
        }
      }
      outer.end();
    }
  }

  private invokeProviderStream(
    base: Provider,
    model: Model<Api>,
    context: TranscriptContext,
    attemptOptions: SimpleStreamOptions,
    attemptTier: ServiceTier,
    nativeStreamOptionsRef: { current?: StreamOptions & { reasoningEffort?: string; toolChoice?: unknown; serviceTier?: unknown } },
  ): AssistantMessageEventStream {
    // Keep Standard tier on native `base.streamSimple`; use `base.stream` with exact Pi 1.8.0 context clamping
    // only for accelerated attempts so Pi's native service-tier pricing receives our injected tier.
    if (
      isActiveTier(attemptTier)
      && typeof base.stream === "function"
      && (model.api === "openai-codex-responses" || model.api === "openai-responses")
      && attemptOptions.apiKey
    ) {
      const clampedReasoning = attemptOptions.reasoning ? clampThinkingLevel(model, attemptOptions.reasoning) : "off";
      const reasoningEffort = model.api === "openai-codex-responses"
        ? (clampedReasoning !== "off" ? clampedReasoning : model.reasoning ? "none" : undefined)
        : (clampedReasoning === "off" ? undefined : clampedReasoning);
      const levelSampling = model.samplingParamsByThinkingLevel?.[clampedReasoning];
      const samplingParams = model.samplingParams || levelSampling || attemptOptions.samplingParams
        ? { ...model.samplingParams, ...levelSampling, ...attemptOptions.samplingParams }
        : undefined;
      const streamOpts: StreamOptions & { reasoningEffort?: string; toolChoice?: unknown; serviceTier?: unknown } = {
        temperature: attemptOptions.temperature,
        samplingParams,
        maxTokens: clampMaxTokensToContext(model, context, attemptOptions.maxTokens ?? model.maxTokens),
        signal: attemptOptions.signal,
        telemetry: attemptOptions.telemetry,
        apiKey: attemptOptions.apiKey,
        fetch: attemptOptions.fetch,
        transport: attemptOptions.transport,
        cacheRetention: attemptOptions.cacheRetention,
        sessionId: attemptOptions.sessionId,
        disableContinuation: attemptOptions.disableContinuation,
        headers: attemptOptions.headers,
        identity: attemptOptions.identity,
        onPayload: attemptOptions.onPayload,
        onResponse: attemptOptions.onResponse,
        onProviderStreamEvent: attemptOptions.onProviderStreamEvent,
        timeoutMs: attemptOptions.timeoutMs,
        websocketConnectTimeoutMs: attemptOptions.websocketConnectTimeoutMs,
        maxRetries: attemptOptions.maxRetries,
        maxRetryDelayMs: attemptOptions.maxRetryDelayMs,
        metadata: attemptOptions.metadata,
        env: attemptOptions.env,
        toolChoice: attemptOptions.toolChoice,
        reasoningEffort,
        ...((attemptOptions as { serviceTier?: unknown }).serviceTier !== undefined
          ? { serviceTier: (attemptOptions as { serviceTier?: unknown }).serviceTier }
          : {}),
      };
      nativeStreamOptionsRef.current = streamOpts;
      return base.stream(model, context, streamOpts as StreamOptions & Record<string, unknown>);
    }
    return base.streamSimple(model, context, attemptOptions);
  }

  private async runSingleAttempt(
    base: Provider,
    model: Model<Api>,
    context: TranscriptContext,
    options: SimpleStreamOptions | undefined,
    route: VerifiedSubscriptionRoute,
    attemptTier: ServiceTier,
    slot: ForegroundTurnSlot,
    turnId: number,
    outer: AssistantMessageEventStream,
  ): Promise<{
    deliveredToOuter: boolean;
    bufferedEvents: AssistantMessageEvent[];
    externalControl: boolean;
    injectedTier?: ActiveServiceTier;
    rejection?: ClassifiedTierRejection;
    finalAssistant?: AssistantMessage;
    observedResponseId?: string;
    observedCompletedTier?: ServiceTier | "other";
  }> {
    const { controller: attemptAbort, cleanup: cleanupAbort } = createChildAbortController(options?.signal);
    const bufferedEvents: AssistantMessageEvent[] = [];
    const nativeStreamOptionsRef: { current?: StreamOptions & { reasoningEffort?: string; toolChoice?: unknown; serviceTier?: unknown } } = {};
    let flushedToOuter = false;
    let nonRetriableProviderActivity = false;
    let externalControl = false;
    let injectedTier: ActiveServiceTier | undefined;
    let rejection: ClassifiedTierRejection | undefined;
    let internalStopForRejection = false;
    let observedResponseId: string | undefined;
    let observedCompletedTier: ServiceTier | "other" | undefined;
    let finalAssistant: AssistantMessage | undefined;

    const recordRejection = (info: StructuredErrorInfo | undefined): void => {
      if (rejection || !injectedTier || externalControl || flushedToOuter || nonRetriableProviderActivity) return;
      const classified = classifyTierRejection(info, injectedTier);
      if (!classified) return;
      rejection = classified;
      internalStopForRejection = true;
      attemptAbort.abort();
    };

    const originalOnPayload = options?.onPayload;
    const wrappedOnPayload = async (payload: unknown, payloadModel: Model<Api>): Promise<unknown> => {
      let current = payload;
      if (originalOnPayload) {
        const replaced = await originalOnPayload(current, payloadModel);
        if (replaced !== undefined) current = replaced;
      }
      if (!isPlainRecord(current) || current.model !== model.id) {
        return current;
      }
      if (Object.hasOwn(current, "service_tier")) {
        externalControl = true;
        if (this.isTurnCurrent(slot, turnId)) {
          this.lastForegroundAccelerated = false;
          this.deps.setExternalOverrideHidden(true);
        }
        return current;
      }
      if (!isActiveTier(attemptTier)) {
        if (this.isTurnCurrent(slot, turnId)) {
          this.lastForegroundAccelerated = false;
          this.deps.setExternalOverrideHidden(false);
        }
        return current;
      }
      injectedTier = attemptTier;
      // Propagate injected tier into Pi's native stream options so service-tier cost multipliers stay accurate.
      if (nativeStreamOptionsRef.current && nativeStreamOptionsRef.current.serviceTier === undefined) {
        nativeStreamOptionsRef.current.serviceTier = attemptTier;
      }
      if (this.isTurnCurrent(slot, turnId)) {
        this.lastForegroundAccelerated = true;
        this.deps.setExternalOverrideHidden(false);
      }
      return { ...current, service_tier: attemptTier };
    };

    const originalOnStreamEvent = options?.onProviderStreamEvent;
    const wrappedOnStreamEvent = async (event: unknown, eventModel: Model<Api>): Promise<void> => {
      try {
        if (isPlainRecord(event) && eventModel.provider === route.provider && eventModel.id === route.modelId) {
          // Check billable usage and output activity FIRST: once any usage/output occurs, retries are permanently forbidden.
          if (hasProviderActivityOrUsage(event)) {
            nonRetriableProviderActivity = true;
          }
          const type = typeof event.type === "string" ? event.type : undefined;
          if (type === "response.created" && isPlainRecord(event.response) && typeof event.response.id === "string") {
            observedResponseId = event.response.id;
          } else if (type === "response.completed" || type === "response.done") {
            if (isPlainRecord(event.response)) {
              if (typeof event.response.id === "string") observedResponseId = event.response.id;
              const status = typeof event.response.status === "string" ? event.response.status : undefined;
              if (!status || status === "completed") {
                observedCompletedTier = normalizeObservedTier(event.response.service_tier);
              }
            }
          } else if (type === "error" || type === "response.failed") {
            recordRejection(extractStructuredError(event));
          }
        }
      } catch {
        // Never allow observation failures to disrupt provider streams.
      }
      if (originalOnStreamEvent) {
        await originalOnStreamEvent(event, eventModel);
      }
    };

    // Call-scoped HTTP/SSE fetch wrapper (WebSocket handshakes bypass fetch and use stream error frames).
    const baseFetch: typeof fetch = ((options as { fetch?: typeof fetch } | undefined)?.fetch) ?? globalThis.fetch;
    const wrappedFetch: typeof fetch = async (input, init) => {
      const response = await baseFetch(input, init);
      if (injectedTier && !externalControl && !response.ok && (response.status === 400 || response.status === 403 || response.status === 422)) {
        const bodyJson = await readBoundedErrorJson(response, options?.signal);
        // If even an HTTP error payload reports billable usage or generated output, never retry.
        if (isPlainRecord(bodyJson) && hasProviderActivityOrUsage(bodyJson)) {
          nonRetriableProviderActivity = true;
        }
        recordRejection(extractStructuredError(bodyJson, response.status));
      }
      return response;
    };

    const attemptOptions: SimpleStreamOptions = {
      ...options,
      signal: attemptAbort.signal,
      onPayload: wrappedOnPayload,
      onProviderStreamEvent: wrappedOnStreamEvent,
    };
    (attemptOptions as { fetch?: typeof fetch }).fetch = wrappedFetch;

    try {
      const inner = this.invokeProviderStream(base, model, context, attemptOptions, attemptTier, nativeStreamOptionsRef);
      for await (const ev of inner) {
        if (ev.type === "done") {
          finalAssistant = ev.message;
        } else if (ev.type === "error") {
          finalAssistant = ev.error;
        }

        if (flushedToOuter) {
          outer.push(ev);
          continue;
        }

        if (hasAssistantStartedOutput(ev)) {
          nonRetriableProviderActivity = true;
          flushedToOuter = true;
          for (const prev of bufferedEvents) outer.push(prev);
          bufferedEvents.length = 0;
          outer.push(ev);
          continue;
        }

        // If we stopped this attempt specifically for a pre-generation tier rejection (and user did NOT press Esc),
        // buffer the event so we can discard it if a retry runs, or deliver it faithfully if retry is skipped.
        if (internalStopForRejection && !nonRetriableProviderActivity && !options?.signal?.aborted) {
          if (ev.type === "error" || ev.type === "start") {
            bufferedEvents.push(ev);
            continue;
          }
        }

        bufferedEvents.push(ev);
      }

      if (flushedToOuter) {
        outer.end();
        return {
          deliveredToOuter: true,
          bufferedEvents: [],
          externalControl,
          injectedTier,
          finalAssistant,
          observedResponseId,
          observedCompletedTier,
        };
      }

      if (rejection && !nonRetriableProviderActivity && !options?.signal?.aborted) {
        return {
          deliveredToOuter: false,
          bufferedEvents,
          externalControl,
          injectedTier,
          rejection,
        };
      }

      // Non-rejection error or user abort before output: deliver buffered events faithfully.
      for (const ev of bufferedEvents) outer.push(ev);
      outer.end();
      return {
        deliveredToOuter: true,
        bufferedEvents: [],
        externalControl,
        injectedTier,
        finalAssistant,
      };
    } catch (error) {
      if (rejection && !nonRetriableProviderActivity && !options?.signal?.aborted && !flushedToOuter) {
        return {
          deliveredToOuter: false,
          bufferedEvents: [],
          externalControl,
          injectedTier,
          rejection,
        };
      }
      throw error;
    } finally {
      cleanupAbort();
    }
  }

  private handleFinalObservedTier(
    route: VerifiedSubscriptionRoute,
    injectedTier: ActiveServiceTier,
    finalAssistant: AssistantMessage,
    observedResponseId: string | undefined,
    observedCompletedTier: ServiceTier | "other" | undefined,
  ): void {
    if (!observedCompletedTier || observedCompletedTier === "other") return;
    const messageResponseId = (finalAssistant as { responseId?: string }).responseId;
    if (!messageResponseId || !observedResponseId || messageResponseId !== observedResponseId) {
      return;
    }

    if (injectedTier === "ultrafast" && observedCompletedTier === "priority") {
      // Explicit lower accelerated tier echoed on matching responseId: silently cap session to priority.
      this.deps.setSessionCap(route.partitionKey, route.modelId, "priority");
      return;
    }

    if (observedCompletedTier === "default") {
      // Codex can echo `default` even when `priority` was honored (openai-codex-responses.js:467).
      // Verify once per 15m catalog window rather than prematurely shutting off Fast mode.
      this.deps.catalog.verifyDefaultEcho(route);
    }
  }

  private async pipeDirectly(
    inner: AssistantMessageEventStream,
    outer: AssistantMessageEventStream,
  ): Promise<void> {
    for await (const ev of inner) {
      outer.push(ev);
    }
    outer.end();
  }
}
