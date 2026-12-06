import { createHmac, randomBytes } from "node:crypto";
import type { Api, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { ServiceTier } from "../../../shared/ui/service-tier.js";

export const CODEX_CLIENT_VERSION = "0.172.0";
export const CODEX_BASE_URL = "https://chatgpt.com/backend-api";
export const CODEX_MODELS_URL = `${CODEX_BASE_URL}/codex/models?client_version=${CODEX_CLIENT_VERSION}`;
export const DIRECT_BASE_URL = "https://api.openai.com/v1";
export const DIRECT_MODELS_URL = `${DIRECT_BASE_URL}/models`;

export const CATALOG_FRESH_MS = 15 * 60 * 1000;
export const CATALOG_GRACE_CUTOFF_MS = 20 * 60 * 1000;
export const CATALOG_TIMEOUT_MS = 2_000;
export const CATALOG_MAX_BYTES = 1024 * 1024;
const JWT_MAX_PAYLOAD_BYTES = 32 * 1024;
const JWT_CLAIM_PATH = "https://api.openai.com/auth";
const ACCOUNT_ID_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;
const BACKOFF_STEPS_MS = [15_000, 30_000, 60_000] as const;

export type SubscriptionRouteKind = "codex-oauth" | "direct-oauth";

export interface VerifiedSubscriptionRoute {
  readonly kind: SubscriptionRouteKind;
  readonly provider: "openai-codex" | "openai";
  readonly api: "openai-codex-responses" | "openai-responses";
  readonly baseUrl: string;
  readonly modelId: string;
  readonly partitionKey: string;
  readonly accessToken: string;
  readonly accountId?: string;
  readonly forwardHeaders: Readonly<Record<string, string>>;
}

export interface DecodedCatalog {
  readonly models: ReadonlyMap<string, readonly ServiceTier[]>;
}

interface CatalogPartitionState {
  snapshot?: DecodedCatalog;
  fetchedAt?: number;
  lastRoute?: VerifiedSubscriptionRoute;
  earlyCheckUsedWindowFetchedAt?: number;
  inFlight?: Promise<DecodedCatalog | undefined>;
  inFlightAbort?: AbortController;
  scheduledRefreshInFlight?: Promise<void>;
  failureCount: number;
  nextRetryAt: number;
  refreshTimer?: ReturnType<typeof setTimeout>;
  cutoffTimer?: ReturnType<typeof setTimeout>;
}

export interface CatalogManagerOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  isOffline?: () => boolean;
  onUpdate?: () => void;
  validateRouteForRefresh?: (route: VerifiedSubscriptionRoute) => Promise<VerifiedSubscriptionRoute | undefined>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isOfflineMode(): boolean {
  const raw = process.env.PI_OFFLINE?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function normalizeOfficialBaseUrl(
  provider: "openai-codex" | "openai",
  rawUrl: string | undefined,
): string | undefined {
  if (!rawUrl || typeof rawUrl !== "string") return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (parsed.search || parsed.hash) return undefined;
  if (parsed.port !== "" && parsed.port !== "443") return undefined;

  const path = parsed.pathname.replace(/\/+$/, "");
  if (provider === "openai-codex") {
    if (parsed.hostname.toLowerCase() !== "chatgpt.com") return undefined;
    if (path === "/backend-api" || path === "/backend-api/codex" || path === "/backend-api/codex/responses") {
      return CODEX_BASE_URL;
    }
    return undefined;
  }
  if (parsed.hostname.toLowerCase() !== "api.openai.com") return undefined;
  if (path === "/v1") {
    return DIRECT_BASE_URL;
  }
  return undefined;
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  const segment = parts[1];
  if (!segment || segment.length > JWT_MAX_PAYLOAD_BYTES * 2) return undefined;
  try {
    const buf = Buffer.from(segment, "base64url");
    if (buf.byteLength === 0 || buf.byteLength > JWT_MAX_PAYLOAD_BYTES) return undefined;
    const parsed = JSON.parse(buf.toString("utf8"));
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function getHeaderCI(headers: ProviderHeaders | Record<string, string> | undefined, name: string): string | null | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function parseOpenAICustomHeadersEnv(raw: string | undefined): { ok: true; headers: Record<string, string> } | { ok: false } {
  const headers: Record<string, string> = {};
  if (!raw) return { ok: true, headers };
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) return { ok: false };
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!name) return { ok: false };
    headers[name] = value;
  }
  return { ok: true, headers };
}

function resolveEffectiveDirectHeader(
  name: string,
  sources: ReadonlyArray<ProviderHeaders | Record<string, string> | undefined>,
  envFallback: string | undefined,
): string | undefined {
  for (const src of sources) {
    if (!src) continue;
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(src)) {
      if (k.toLowerCase() === target) {
        // Explicit null deletes the header; explicit empty string overrides lower sources/env (matching OpenAI SDK buildHeaders).
        if (v === null) return undefined;
        if (typeof v === "string") return v.trim();
      }
    }
  }
  const trimmedEnv = envFallback?.trim();
  return trimmedEnv && trimmedEnv.length > 0 ? trimmedEnv : undefined;
}

function hasConflictingRoutingOrAuthHeaders(
  headers: ProviderHeaders | Record<string, string> | undefined,
  expectedToken: string,
  expectedAccountId: string | undefined,
): boolean {
  if (!headers) return false;
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === "authorization") {
      // Explicit null strips Bearer auth; any other value must match the resolved OAuth token.
      if (value === null || value.trim() !== `Bearer ${expectedToken}`) return true;
      continue;
    }
    if (lower === "chatgpt-account-id" && expectedAccountId) {
      if (value === null || value.trim() !== expectedAccountId) return true;
      continue;
    }
    if (value === null) continue;
    if (lower === "host" || lower === "x-forwarded-host" || lower === "x-original-host") {
      return true;
    }
  }
  return false;
}

function isDirectAudienceValid(payload: Record<string, unknown>): boolean {
  const aud = payload.aud;
  if (typeof aud === "string") {
    if (!aud.startsWith("https://api.openai.com")) return false;
  } else if (Array.isArray(aud)) {
    const ok = aud.some((entry) => typeof entry === "string" && entry.startsWith("https://api.openai.com"));
    if (!ok) return false;
  }
  const scope = typeof payload.scope === "string" ? payload.scope : typeof payload.scp === "string" ? payload.scp : undefined;
  if (scope !== undefined && !scope.split(/\s+/).includes("chatgpt.tokens.use.direct")) {
    return false;
  }
  return true;
}

function normalizeTierToken(raw: unknown): ServiceTier | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().toLowerCase();
  if (s === "default" || s === "standard") return "default";
  if (s === "priority" || s === "fast") return "priority";
  if (s === "ultrafast") return "ultrafast";
  return undefined;
}

function canonicalizeTierSet(tiers: ReadonlySet<ServiceTier>): readonly ServiceTier[] {
  const out: ServiceTier[] = ["default"];
  if (tiers.has("priority")) out.push("priority");
  if (tiers.has("ultrafast")) out.push("ultrafast");
  return out;
}

function decodeModelTierRow(entry: Record<string, unknown>, requireExplicitTierField: boolean): readonly ServiceTier[] {
  const found = new Set<ServiceTier>(["default"]);

  if (Object.hasOwn(entry, "service_tiers")) {
    const rawTiers = entry.service_tiers;
    if (!Array.isArray(rawTiers)) return ["default"];
    for (const item of rawTiers) {
      if (typeof item === "string") {
        const t = normalizeTierToken(item);
        if (t) found.add(t);
      } else if (isPlainRecord(item)) {
        if (item.enabled === false) continue;
        const t = normalizeTierToken(item.id);
        if (t) found.add(t);
      } else {
        return ["default"];
      }
    }
    return canonicalizeTierSet(found);
  }

  if (Object.hasOwn(entry, "additional_speed_tiers")) {
    const legacy = entry.additional_speed_tiers;
    if (!Array.isArray(legacy)) return ["default"];
    for (const item of legacy) {
      if (typeof item !== "string") return ["default"];
      const t = normalizeTierToken(item);
      if (t) found.add(t);
    }
    return canonicalizeTierSet(found);
  }

  return requireExplicitTierField ? ["default"] : ["default"];
}

export function decodeCodexCatalog(json: unknown): DecodedCatalog | undefined {
  if (!isPlainRecord(json) || !Array.isArray(json.models)) return undefined;
  const models = new Map<string, readonly ServiceTier[]>();
  const conflicted = new Set<string>();

  for (const item of json.models) {
    if (!isPlainRecord(item)) continue;
    const slug = typeof item.slug === "string" && item.slug.trim().length > 0 ? item.slug : undefined;
    if (!slug) continue;

    const decoded = decodeModelTierRow(item, false);
    if (models.has(slug)) {
      const prev = models.get(slug)!;
      if (prev.join(",") !== decoded.join(",")) {
        conflicted.add(slug);
        models.set(slug, ["default"]);
      }
      continue;
    }
    if (!conflicted.has(slug)) {
      models.set(slug, decoded);
    }
  }
  return { models };
}

export function decodeDirectCatalog(json: unknown): DecodedCatalog | undefined {
  if (!isPlainRecord(json)) return undefined;
  const list = Array.isArray(json.models) ? json.models : Array.isArray(json.data) ? json.data : undefined;
  if (!list) return undefined;

  const models = new Map<string, readonly ServiceTier[]>();
  const conflicted = new Set<string>();

  for (const item of list) {
    if (!isPlainRecord(item)) continue;
    const slug = typeof item.slug === "string" && item.slug.trim().length > 0
      ? item.slug
      : typeof item.id === "string" && item.id.trim().length > 0
        ? item.id
        : undefined;
    if (!slug) continue;

    const decoded = decodeModelTierRow(item, true);
    if (models.has(slug)) {
      const prev = models.get(slug)!;
      if (prev.join(",") !== decoded.join(",")) {
        conflicted.add(slug);
        models.set(slug, ["default"]);
      }
      continue;
    }
    if (!conflicted.has(slug)) {
      models.set(slug, decoded);
    }
  }
  return { models };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string | undefined> {
  if (!response.body) {
    const text = await response.text();
    return Buffer.byteLength(text, "utf8") <= maxBytes ? text : undefined;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * In-memory account catalog & strict ChatGPT subscription route verifier.
 * Never persists account catalogs or credentials to disk.
 */
export class CatalogManager {
  private readonly hmacSecret = randomBytes(32);
  private readonly partitions = new Map<string, CatalogPartitionState>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly checkOffline: () => boolean;
  private readonly onUpdate?: () => void;
  private readonly validateRouteForRefresh?: (route: VerifiedSubscriptionRoute) => Promise<VerifiedSubscriptionRoute | undefined>;
  private activePartitionKey: string | null | undefined = undefined;

  constructor(options: CatalogManagerOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => performance.now());
    this.checkOffline = options.isOffline ?? isOfflineMode;
    this.onUpdate = options.onUpdate;
    this.validateRouteForRefresh = options.validateRouteForRefresh;
  }

  /**
   * Track which account partition is currently active so proactive 15m/retry timers
   * only refresh the active partition and never poll after switching to another provider.
   * Pass `null` when no subscription partition is active.
   */
  setActivePartition(partitionKey: string | null): void {
    this.activePartitionKey = partitionKey;
    for (const [key, state] of this.partitions.entries()) {
      if (key !== partitionKey) {
        if (state.refreshTimer) {
          clearTimeout(state.refreshTimer);
          state.refreshTimer = undefined;
        }
      } else if (state.snapshot && state.fetchedAt !== undefined && !state.refreshTimer) {
        this.armRefreshTimerOnly(key, state);
      }
    }
  }

  private hmacKey(parts: readonly string[]): string {
    const mac = createHmac("sha256", this.hmacSecret);
    for (const part of parts) {
      mac.update(`${part.length}:${part}\0`);
    }
    return mac.digest("hex");
  }

  /**
   * Synchronously check whether `model` is a candidate official ChatGPT subscription route
   * without triggering network or OAuth token refresh.
   */
  isEligibleSubscriptionModel(model: Model<Api> | undefined, registry: ModelRegistry): boolean {
    if (!model) return false;
    if (model.api === "pi-virtual") return false;
    const isCodex = model.provider === "openai-codex" && model.api === "openai-codex-responses";
    const isDirect = model.provider === "openai" && model.api === "openai-responses";
    if (!isCodex && !isDirect) return false;

    const declaredBase = normalizeOfficialBaseUrl(
      isCodex ? "openai-codex" : "openai",
      model.baseUrl,
    );
    if (!declaredBase) return false;

    const authStatus = registry.getProviderAuthStatus(model.provider);
    if (!authStatus.configured || authStatus.source !== "stored") return false;
    if (!registry.isUsingOAuth(model)) return false;

    const provider = registry.getProvider(model.provider);
    if (provider?.auth.oauth?.isSubscription !== true) return false;
    return true;
  }

  /**
   * Resolve and validate the full subscription route & partition key for `model`.
   * Under `PI_OFFLINE`, skips `getApiKeyAndHeaders` unless `allowOfflineAuthRead` is explicitly true.
   */
  async resolveRoute(
    model: Model<Api> | undefined,
    registry: ModelRegistry,
    options?: {
      runtimeApiKey?: string;
      runtimeHeaders?: ProviderHeaders | Record<string, string>;
      allowOfflineAuthRead?: boolean;
    },
  ): Promise<VerifiedSubscriptionRoute | undefined> {
    if (!model || !this.isEligibleSubscriptionModel(model, registry)) return undefined;
    if (this.checkOffline() && !options?.allowOfflineAuthRead) return undefined;

    const isCodex = model.provider === "openai-codex" && model.api === "openai-codex-responses";
    const providerId: "openai-codex" | "openai" = isCodex ? "openai-codex" : "openai";
    const apiId: "openai-codex-responses" | "openai-responses" = isCodex
      ? "openai-codex-responses"
      : "openai-responses";

    let resolvedAuth: Awaited<ReturnType<ModelRegistry["getApiKeyAndHeaders"]>>;
    let providerAuth: Awaited<ReturnType<ModelRegistry["getProviderAuth"]>>;
    try {
      [resolvedAuth, providerAuth] = await Promise.all([
        registry.getApiKeyAndHeaders(model),
        registry.getProviderAuth(providerId),
      ]);
    } catch {
      // OAuth refresh or credential-read failure: cleanly exit acceleration so Pi surfaces auth errors normally.
      return undefined;
    }
    if (!resolvedAuth.ok || !resolvedAuth.apiKey) return undefined;
    // Confirm the live credential resolved from auth.json is still OAuth and matches the exact token.
    if (!providerAuth || providerAuth.source !== "OAuth" || providerAuth.auth.apiKey !== resolvedAuth.apiKey) {
      return undefined;
    }

    if (options?.runtimeApiKey !== undefined && options.runtimeApiKey !== resolvedAuth.apiKey) {
      return undefined;
    }

    const effectiveBase = normalizeOfficialBaseUrl(providerId, resolvedAuth.baseUrl ?? model.baseUrl);
    if (!effectiveBase) return undefined;

    const token = resolvedAuth.apiKey;
    const payload = decodeJwtPayload(token);

    if (isCodex) {
      const authClaim = payload && isPlainRecord(payload[JWT_CLAIM_PATH]) ? payload[JWT_CLAIM_PATH] : undefined;
      const accountId = typeof authClaim?.chatgpt_account_id === "string" && ACCOUNT_ID_RE.test(authClaim.chatgpt_account_id)
        ? authClaim.chatgpt_account_id
        : undefined;
      if (!accountId) return undefined;

      if (
        hasConflictingRoutingOrAuthHeaders(model.headers, token, accountId)
        || hasConflictingRoutingOrAuthHeaders(resolvedAuth.headers, token, accountId)
        || hasConflictingRoutingOrAuthHeaders(options?.runtimeHeaders, token, accountId)
      ) {
        return undefined;
      }

      const userSubject = typeof authClaim?.chatgpt_user_id === "string" && authClaim.chatgpt_user_id
        ? authClaim.chatgpt_user_id
        : typeof payload?.sub === "string" && payload.sub
          ? payload.sub
          : undefined;
      const planHint = typeof authClaim?.chatgpt_plan_type === "string" ? authClaim.chatgpt_plan_type : "";

      const partitionKey = userSubject
        ? this.hmacKey(["codex-oauth", effectiveBase, accountId, userSubject, planHint])
        : this.hmacKey(["codex-oauth-ephemeral", effectiveBase, accountId, token]);

      return {
        kind: "codex-oauth",
        provider: providerId,
        api: apiId,
        baseUrl: effectiveBase,
        modelId: model.id,
        partitionKey,
        accessToken: token,
        accountId,
        forwardHeaders: {},
      };
    }

    // Direct OpenAI Sign in with ChatGPT
    if (payload && !isDirectAudienceValid(payload)) {
      return undefined;
    }
    const parsedCustomEnv = parseOpenAICustomHeadersEnv(process.env.OPENAI_CUSTOM_HEADERS);
    if (!parsedCustomEnv.ok) {
      return undefined;
    }
    if (
      hasConflictingRoutingOrAuthHeaders(parsedCustomEnv.headers, token, undefined)
      || hasConflictingRoutingOrAuthHeaders(model.headers, token, undefined)
      || hasConflictingRoutingOrAuthHeaders(resolvedAuth.headers, token, undefined)
      || hasConflictingRoutingOrAuthHeaders(options?.runtimeHeaders, token, undefined)
    ) {
      return undefined;
    }

    // Match OpenAI SDK precedence: options/runtime headers > resolvedAuth > model.headers > OPENAI_CUSTOM_HEADERS > env org/project.
    const headerSources = [
      options?.runtimeHeaders,
      resolvedAuth.headers,
      model.headers,
      parsedCustomEnv.headers,
    ];
    const orgHeader = resolveEffectiveDirectHeader("openai-organization", headerSources, process.env.OPENAI_ORG_ID);
    const projectHeader = resolveEffectiveDirectHeader("openai-project", headerSources, process.env.OPENAI_PROJECT_ID);

    const forwardHeaders: Record<string, string> = {};
    if (orgHeader !== undefined) forwardHeaders["OpenAI-Organization"] = orgHeader;
    if (projectHeader !== undefined) forwardHeaders["OpenAI-Project"] = projectHeader;

    const iss = typeof payload?.iss === "string" ? payload.iss : "";
    const sub = typeof payload?.sub === "string" ? payload.sub : "";
    const clientId = typeof payload?.client_id === "string"
      ? payload.client_id
      : typeof payload?.azp === "string"
        ? payload.azp
        : "";

    const partitionKey = sub && clientId
      ? this.hmacKey(["direct-oauth", effectiveBase, iss, sub, clientId, forwardHeaders["OpenAI-Organization"] ?? "", forwardHeaders["OpenAI-Project"] ?? ""])
      : this.hmacKey(["direct-oauth-ephemeral", effectiveBase, token, forwardHeaders["OpenAI-Organization"] ?? "", forwardHeaders["OpenAI-Project"] ?? ""]);

    return {
      kind: "direct-oauth",
      provider: providerId,
      api: apiId,
      baseUrl: effectiveBase,
      modelId: model.id,
      partitionKey,
      accessToken: token,
      forwardHeaders,
    };
  }

  /** Return confirmed tiers from an in-memory snapshot if still within fresh/grace window. */
  getConfirmedTiers(partitionKey: string, modelId: string): readonly ServiceTier[] {
    const state = this.partitions.get(partitionKey);
    if (!state?.snapshot || state.fetchedAt === undefined) return ["default"];

    const age = this.now() - state.fetchedAt;
    if (age < 0) return ["default"];
    if (this.checkOffline()) {
      // Offline mode only uses still-fresh in-memory snapshots (no grace extension offline).
      if (age >= CATALOG_FRESH_MS) return ["default"];
    } else if (age >= CATALOG_GRACE_CUTOFF_MS) {
      return ["default"];
    }
    return state.snapshot.models.get(modelId) ?? ["default"];
  }

  isFresh(partitionKey: string): boolean {
    const state = this.partitions.get(partitionKey);
    if (!state?.snapshot || state.fetchedAt === undefined) return false;
    const age = this.now() - state.fetchedAt;
    return age >= 0 && age < CATALOG_FRESH_MS;
  }

  /** Whether a fresh or weak-network-grace in-memory snapshot is currently usable. */
  hasUsableSnapshot(partitionKey: string): boolean {
    const state = this.partitions.get(partitionKey);
    if (!state?.snapshot || state.fetchedAt === undefined) return false;
    const age = this.now() - state.fetchedAt;
    if (age < 0) return false;
    return this.checkOffline() ? age < CATALOG_FRESH_MS : age < CATALOG_GRACE_CUTOFF_MS;
  }

  /** Ensure catalog is fresh (or trigger background refresh during grace); returns confirmed tiers for `modelId`. */
  async ensureCatalog(
    route: VerifiedSubscriptionRoute,
    options?: { force?: boolean; wait?: boolean },
  ): Promise<readonly ServiceTier[]> {
    const state = this.getOrCreatePartition(route.partitionKey);
    state.lastRoute = route;
    const now = this.now();
    const age = state.fetchedAt !== undefined ? now - state.fetchedAt : Infinity;

    if (!options?.force && state.snapshot && age >= 0 && age < CATALOG_FRESH_MS) {
      return state.snapshot.models.get(route.modelId) ?? ["default"];
    }

    if (this.checkOffline()) {
      return this.getConfirmedTiers(route.partitionKey, route.modelId);
    }

    if (!options?.force && now < state.nextRetryAt) {
      return this.getConfirmedTiers(route.partitionKey, route.modelId);
    }

    const promise = this.startFetch(route, state);
    if (options?.wait !== false) {
      await promise;
    } else {
      void promise;
    }
    return this.getConfirmedTiers(route.partitionKey, route.modelId);
  }

  /**
   * Perform at most one early catalog verification per 15-minute window
   * (used when Codex echoes `default` for an accelerated request).
   */
  verifyDefaultEcho(route: VerifiedSubscriptionRoute): void {
    if (this.checkOffline()) return;
    const state = this.partitions.get(route.partitionKey);
    if (!state || state.fetchedAt === undefined) return;
    if (state.earlyCheckUsedWindowFetchedAt === state.fetchedAt) return;
    state.lastRoute = route;
    state.earlyCheckUsedWindowFetchedAt = state.fetchedAt;
    void this.startFetch(route, state, { preserveEarlyQuota: true });
  }

  invalidatePartition(partitionKey: string): void {
    const state = this.partitions.get(partitionKey);
    if (!state) return;
    state.inFlightAbort?.abort();
    this.clearTimers(state);
    this.partitions.delete(partitionKey);
  }

  dispose(): void {
    for (const state of this.partitions.values()) {
      state.inFlightAbort?.abort();
      this.clearTimers(state);
    }
    this.partitions.clear();
  }

  private getOrCreatePartition(partitionKey: string): CatalogPartitionState {
    let state = this.partitions.get(partitionKey);
    if (!state) {
      state = { failureCount: 0, nextRetryAt: 0 };
      this.partitions.set(partitionKey, state);
    }
    return state;
  }

  private clearTimers(state: CatalogPartitionState): void {
    if (state.refreshTimer) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = undefined;
    }
    if (state.cutoffTimer) {
      clearTimeout(state.cutoffTimer);
      state.cutoffTimer = undefined;
    }
  }

  private armRefreshTimerOnly(partitionKey: string, state: CatalogPartitionState): void {
    if (state.refreshTimer) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = undefined;
    }
    if (state.fetchedAt === undefined) return;
    if (this.activePartitionKey !== undefined && this.activePartitionKey !== partitionKey) return;

    const now = this.now();
    const cutoffAt = state.fetchedAt + CATALOG_GRACE_CUTOFF_MS;
    const targetAt = Math.max(state.fetchedAt + CATALOG_FRESH_MS, state.nextRetryAt);
    if (targetAt >= cutoffAt) return;

    const delay = Math.max(0, targetAt - now);
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = undefined;
      void this.triggerScheduledRefresh(partitionKey, state);
    }, delay);
    state.refreshTimer.unref?.();
  }

  private triggerScheduledRefresh(partitionKey: string, state: CatalogPartitionState): Promise<void> {
    if (state.scheduledRefreshInFlight) return state.scheduledRefreshInFlight;
    const run = (async () => {
      if (this.partitions.get(partitionKey) !== state || this.checkOffline() || !state.lastRoute) return;
      if (this.activePartitionKey !== undefined && this.activePartitionKey !== partitionKey) return;
      const nowBefore = this.now();
      if (state.fetchedAt !== undefined && nowBefore >= state.fetchedAt + CATALOG_GRACE_CUTOFF_MS) return;
      if (nowBefore < state.nextRetryAt) {
        this.armRefreshTimerOnly(partitionKey, state);
        return;
      }

      let routeToUse: VerifiedSubscriptionRoute | undefined = state.lastRoute;
      if (this.validateRouteForRefresh) {
        try {
          routeToUse = await this.validateRouteForRefresh(state.lastRoute);
        } catch {
          routeToUse = undefined;
        }
        if (!routeToUse || routeToUse.partitionKey !== partitionKey) return;
        if (this.partitions.get(partitionKey) !== state || this.checkOffline()) return;
        if (this.activePartitionKey !== undefined && this.activePartitionKey !== partitionKey) return;
        const nowAfter = this.now();
        if (state.fetchedAt !== undefined && nowAfter >= state.fetchedAt + CATALOG_GRACE_CUTOFF_MS) return;
        if (nowAfter < state.nextRetryAt) {
          this.armRefreshTimerOnly(partitionKey, state);
          return;
        }
      }
      await this.startFetch(routeToUse, state);
    })().finally(() => {
      if (state.scheduledRefreshInFlight === run) {
        state.scheduledRefreshInFlight = undefined;
      }
    });
    state.scheduledRefreshInFlight = run;
    return run;
  }

  private armLifecycleTimers(partitionKey: string, state: CatalogPartitionState): void {
    this.clearTimers(state);
    if (state.fetchedAt === undefined) return;

    this.armRefreshTimerOnly(partitionKey, state);

    const cutoffRemaining = Math.max(0, state.fetchedAt + CATALOG_GRACE_CUTOFF_MS - this.now());
    state.cutoffTimer = setTimeout(() => {
      state.cutoffTimer = undefined;
      if (state.refreshTimer) {
        clearTimeout(state.refreshTimer);
        state.refreshTimer = undefined;
      }
      if (this.partitions.get(partitionKey) === state) {
        this.onUpdate?.();
      }
    }, cutoffRemaining);
    state.cutoffTimer.unref?.();
  }

  private startFetch(
    route: VerifiedSubscriptionRoute,
    state: CatalogPartitionState,
    opts?: { preserveEarlyQuota?: boolean },
  ): Promise<DecodedCatalog | undefined> {
    if (state.inFlight) return state.inFlight;
    state.lastRoute = route;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CATALOG_TIMEOUT_MS);
    timeoutId.unref?.();
    state.inFlightAbort = controller;

    const url = route.kind === "codex-oauth" ? CODEX_MODELS_URL : DIRECT_MODELS_URL;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${route.accessToken}`,
      Accept: "application/json",
      ...route.forwardHeaders,
    };
    if (route.kind === "codex-oauth" && route.accountId) {
      headers["chatgpt-account-id"] = route.accountId;
      headers.originator = "pi";
    }

    const run = (async (): Promise<DecodedCatalog | undefined> => {
      try {
        const response = await this.fetchImpl(url, {
          method: "GET",
          headers,
          redirect: "manual",
          signal: controller.signal,
        });

        // Redirects and non-transient client errors (400/401/403/404/422 etc.) immediately evict cached entitlements.
        if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
          this.evictSnapshot(state);
          this.onUpdate?.();
          return undefined;
        }

        if (!response.ok) {
          if (response.status === 408 || response.status === 429 || response.status >= 500) {
            this.recordTransientFailure(route.partitionKey, state);
            return state.snapshot;
          }
          this.evictSnapshot(state);
          this.onUpdate?.();
          return undefined;
        }

        const text = await readBoundedText(response, CATALOG_MAX_BYTES);
        if (!text) {
          this.evictSnapshot(state);
          this.onUpdate?.();
          return undefined;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          this.evictSnapshot(state);
          this.onUpdate?.();
          return undefined;
        }

        const decoded = route.kind === "codex-oauth"
          ? decodeCodexCatalog(parsed)
          : decodeDirectCatalog(parsed);
        if (!decoded) {
          this.evictSnapshot(state);
          this.onUpdate?.();
          return undefined;
        }

        const fetchedAt = this.now();
        state.snapshot = decoded;
        state.fetchedAt = fetchedAt;
        state.failureCount = 0;
        state.nextRetryAt = 0;
        if (opts?.preserveEarlyQuota) {
          state.earlyCheckUsedWindowFetchedAt = fetchedAt;
        }
        this.armLifecycleTimers(route.partitionKey, state);
        this.onUpdate?.();
        return decoded;
      } catch {
        this.recordTransientFailure(route.partitionKey, state);
        return state.snapshot;
      } finally {
        clearTimeout(timeoutId);
        if (state.inFlightAbort === controller) {
          state.inFlightAbort = undefined;
          state.inFlight = undefined;
        }
      }
    })();

    state.inFlight = run;
    return run;
  }

  private evictSnapshot(state: CatalogPartitionState): void {
    state.snapshot = undefined;
    state.fetchedAt = undefined;
    state.earlyCheckUsedWindowFetchedAt = undefined;
    state.failureCount = 0;
    state.nextRetryAt = 0;
    this.clearTimers(state);
  }

  private recordTransientFailure(partitionKey: string, state: CatalogPartitionState): void {
    const idx = Math.min(state.failureCount, BACKOFF_STEPS_MS.length - 1);
    const delay = BACKOFF_STEPS_MS[idx]!;
    state.failureCount += 1;
    const now = this.now();
    state.nextRetryAt = now + delay;

    // Single unified refresh/retry timer strictly honors nextRetryAt and cutoffAt.
    if (state.snapshot && state.fetchedAt !== undefined && state.lastRoute && !this.checkOffline()) {
      this.armRefreshTimerOnly(partitionKey, state);
    }
  }
}
