import { createHmac, randomBytes } from "node:crypto";
import type { Api, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { ServiceTier } from "../../../shared/ui/service-tier.js";

export const CODEX_CLIENT_VERSION = "0.177.3";
export const CODEX_BASE_URL = "https://chatgpt.com/backend-api";
export const CODEX_MODELS_URL = `${CODEX_BASE_URL}/codex/models?client_version=${CODEX_CLIENT_VERSION}`;
export const DIRECT_BASE_URL = "https://api.openai.com/v1";
export const DIRECT_MODELS_URL = `${DIRECT_BASE_URL}/models`;

export const CATALOG_FRESH_MS = 15 * 60 * 1000;
export const CATALOG_GRACE_CUTOFF_MS = 20 * 60 * 1000;
export const CATALOG_FETCH_TIMEOUT_MS = 10_000;
export const CATALOG_TIMEOUT_MS = CATALOG_FETCH_TIMEOUT_MS;
export const FOREGROUND_COLD_WAIT_MS = 2_000;
export const MAX_UNATTENDED_COLD_RETRIES = 4;
export const CATALOG_STORE_MAX_PARTITIONS = 16;
export const CATALOG_MAX_BYTES = 1024 * 1024;
const MAX_SAFE_TIMEOUT_MS = 2_147_483_647;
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

export interface CatalogSnapshotRecord {
  readonly snapshot: DecodedCatalog;
  readonly fetchedAt: number;
  readonly earlyCheckUsedWindowFetchedAt?: number;
}

export interface StoreWriteFence {
  readonly clearEpoch: number;
  readonly seq: number;
}

export interface CatalogSnapshotStoreOptions {
  readonly now?: () => number;
  readonly maxPartitions?: number;
}

export type CatalogLookupMode = "background" | "interactive" | "foreground";

export type CatalogOutcome =
  | "confirmed"
  | "grace"
  | "pending"
  | "transient-failure"
  | "rejected"
  | "offline";

export interface CatalogLookupOptions {
  readonly mode: CatalogLookupMode;
  readonly force?: boolean;
  readonly signal?: AbortSignal;
}

export interface CatalogLookupResult {
  readonly tiers: readonly ServiceTier[];
  readonly outcome: CatalogOutcome;
}

class CatalogAbortReason {
  constructor(readonly kind: "timeout" | "disposed" | "invalidated") {}
}

interface CatalogPartitionState {
  readonly partitionKey: string;
  lastRoute?: VerifiedSubscriptionRoute;
  inFlight?: Promise<void>;
  inFlightAbort?: AbortController;
  inFlightTimeout?: ReturnType<typeof setTimeout>;
  scheduledRefreshInFlight?: Promise<void>;
  failureCount: number;
  nextRetryAt: number;
  lastFailure?: "transient" | "rejected";
  unattendedRetries: number;
  refreshTimer?: ReturnType<typeof setTimeout>;
  cutoffTimer?: ReturnType<typeof setTimeout>;
}

export interface CatalogManagerOptions {
  store?: CatalogSnapshotStore;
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

export function buildCodexOAuthRouteFromToken(params: {
  readonly store: CatalogSnapshotStore;
  readonly baseUrl: string;
  readonly modelId: string;
  readonly accessToken: string;
  readonly expectedAccountId?: string;
}): VerifiedSubscriptionRoute | undefined {
  const effectiveBase = normalizeOfficialBaseUrl("openai-codex", params.baseUrl);
  if (!effectiveBase) return undefined;

  const payload = decodeJwtPayload(params.accessToken);
  const authClaim = payload && isPlainRecord(payload[JWT_CLAIM_PATH]) ? payload[JWT_CLAIM_PATH] : undefined;
  const accountId = typeof authClaim?.chatgpt_account_id === "string" && ACCOUNT_ID_RE.test(authClaim.chatgpt_account_id)
    ? authClaim.chatgpt_account_id
    : undefined;
  if (!accountId) return undefined;
  if (params.expectedAccountId !== undefined && params.expectedAccountId !== accountId) {
    return undefined;
  }

  const userSubject = typeof authClaim?.chatgpt_user_id === "string" && authClaim.chatgpt_user_id
    ? authClaim.chatgpt_user_id
    : typeof payload?.sub === "string" && payload.sub
      ? payload.sub
      : undefined;
  const planHint = typeof authClaim?.chatgpt_plan_type === "string" ? authClaim.chatgpt_plan_type : "";

  const partitionKey = userSubject
    ? params.store.hmacKey(["codex-oauth", effectiveBase, accountId, userSubject, planHint])
    : params.store.hmacKey(["codex-oauth-ephemeral", effectiveBase, accountId, params.accessToken]);

  return {
    kind: "codex-oauth",
    provider: "openai-codex",
    api: "openai-codex-responses",
    baseUrl: effectiveBase,
    modelId: params.modelId,
    partitionKey,
    accessToken: params.accessToken,
    accountId,
    forwardHeaders: {},
  };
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
 * Process-memory catalog snapshots shared across successive sessions of one extension factory.
 * Holds only pure snapshot records, the per-factory HMAC key, monotonic clock, and write fences.
 * Never persists to disk and never stores credentials, routes, or timers.
 */
export class CatalogSnapshotStore {
  readonly now: () => number;
  private readonly hmacSecret = randomBytes(32);
  private readonly maxPartitions: number;
  private readonly entries = new Map<string, CatalogSnapshotRecord>();
  private readonly partitionSeqs = new Map<string, number>();
  private readonly evictionListeners = new Set<(partitionKey: string | null, source?: object) => void>();
  private clearEpoch = 0;
  private nextRequestSeq = 0;

  constructor(options: CatalogSnapshotStoreOptions = {}) {
    this.now = options.now ?? (() => performance.now());
    this.maxPartitions = Math.max(1, options.maxPartitions ?? CATALOG_STORE_MAX_PARTITIONS);
  }

  get size(): number {
    return this.entries.size;
  }

  hmacKey(parts: readonly string[]): string {
    const mac = createHmac("sha256", this.hmacSecret);
    for (const part of parts) {
      mac.update(`${part.length}:${part}\0`);
    }
    return mac.digest("hex");
  }

  /** Allocate a strictly increasing request sequence fenced to the current clear epoch. */
  captureFence(): StoreWriteFence {
    this.nextRequestSeq += 1;
    return {
      clearEpoch: this.clearEpoch,
      seq: this.nextRequestSeq,
    };
  }

  /** Observe the latest committed state version for `partitionKey` (changes on any commit, eviction, or clear). */
  getCommittedVersion(partitionKey: string): { readonly clearEpoch: number; readonly committedSeq: number } {
    return {
      clearEpoch: this.clearEpoch,
      committedSeq: this.partitionSeqs.get(partitionKey) ?? 0,
    };
  }

  read(partitionKey: string, now = this.now()): CatalogSnapshotRecord | undefined {
    const record = this.entries.get(partitionKey);
    if (!record) return undefined;
    const age = now - record.fetchedAt;
    if (age < 0) return undefined;
    if (age >= CATALOG_GRACE_CUTOFF_MS) {
      this.entries.delete(partitionKey);
      return undefined;
    }
    // Refresh LRU order.
    this.entries.delete(partitionKey);
    this.entries.set(partitionKey, record);
    return record;
  }

  isFenceCurrent(partitionKey: string, fence: StoreWriteFence): boolean {
    return fence.clearEpoch === this.clearEpoch
      && fence.seq > (this.partitionSeqs.get(partitionKey) ?? 0);
  }

  writeIfCurrent(
    partitionKey: string,
    record: CatalogSnapshotRecord,
    fence: StoreWriteFence,
    now = this.now(),
  ): boolean {
    if (!this.isFenceCurrent(partitionKey, fence)) return false;

    for (const [key, existing] of this.entries.entries()) {
      const age = now - existing.fetchedAt;
      if (age >= CATALOG_GRACE_CUTOFF_MS) {
        this.entries.delete(key);
      }
    }

    this.partitionSeqs.set(partitionKey, fence.seq);
    this.entries.delete(partitionKey);
    this.entries.set(partitionKey, record);

    while (this.entries.size > this.maxPartitions) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return true;
  }

  markEarlyCheck(partitionKey: string, fetchedAt: number): boolean {
    const record = this.entries.get(partitionKey);
    if (!record || record.fetchedAt !== fetchedAt || record.earlyCheckUsedWindowFetchedAt === fetchedAt) {
      return false;
    }
    this.entries.set(partitionKey, {
      ...record,
      earlyCheckUsedWindowFetchedAt: fetchedAt,
    });
    return true;
  }

  evictIfCurrent(partitionKey: string, fence: StoreWriteFence, source?: object): boolean {
    if (!this.isFenceCurrent(partitionKey, fence)) return false;
    this.partitionSeqs.set(partitionKey, fence.seq);
    this.entries.delete(partitionKey);
    this.notifyEviction(partitionKey, source);
    return true;
  }

  evict(partitionKey: string, source?: object): void {
    this.nextRequestSeq += 1;
    this.partitionSeqs.set(partitionKey, this.nextRequestSeq);
    this.entries.delete(partitionKey);
    this.notifyEviction(partitionKey, source);
  }

  clear(source?: object): void {
    this.entries.clear();
    this.partitionSeqs.clear();
    this.clearEpoch += 1;
    this.notifyEviction(null, source);
  }

  subscribeEviction(listener: (partitionKey: string | null, source?: object) => void): () => void {
    this.evictionListeners.add(listener);
    return () => {
      this.evictionListeners.delete(listener);
    };
  }

  private notifyEviction(partitionKey: string | null, source?: object): void {
    for (const listener of this.evictionListeners) {
      try {
        listener(partitionKey, source);
      } catch {
        // Isolate listener failures across sessions.
      }
    }
  }
}

/**
 * In-memory account catalog & strict ChatGPT subscription route verifier.
 * Never persists account catalogs or credentials to disk.
 */
export class CatalogManager {
  private readonly store: CatalogSnapshotStore;
  private readonly partitions = new Map<string, CatalogPartitionState>();
  private readonly activeWaitCleanups = new Set<() => void>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly checkOffline: () => boolean;
  private readonly onUpdate?: () => void;
  private readonly validateRouteForRefresh?: (route: VerifiedSubscriptionRoute) => Promise<VerifiedSubscriptionRoute | undefined>;
  private readonly unsubscribeEviction: () => void;
  private activePartitionKey: string | null | undefined = undefined;
  private disposed = false;

  constructor(options: CatalogManagerOptions = {}) {
    this.store = options.store ?? new CatalogSnapshotStore({ now: options.now });
    this.now = this.store.now;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.checkOffline = options.isOffline ?? isOfflineMode;
    this.onUpdate = options.onUpdate;
    this.validateRouteForRefresh = options.validateRouteForRefresh;
    this.unsubscribeEviction = this.store.subscribeEviction((partitionKey, source) => {
      if (this.disposed || source === this) return;
      if (partitionKey === null) {
        for (const state of this.partitions.values()) {
          this.clearTimers(state);
        }
        this.onUpdate?.();
        return;
      }
      const state = this.partitions.get(partitionKey);
      if (state) {
        this.clearTimers(state);
        state.lastFailure = "rejected";
        state.failureCount = 0;
        state.nextRetryAt = 0;
        state.unattendedRetries = 0;
      }
      this.onUpdate?.();
    });
  }

  /**
   * Track which account partition is currently active so proactive 15m/retry timers
   * only refresh the active partition and never poll after switching to another provider.
   * Pass `null` when no subscription partition is active.
   */
  setActivePartition(partitionKey: string | null): void {
    this.activePartitionKey = partitionKey;
    for (const [key, state] of this.partitions.entries()) {
      if (key !== partitionKey && state.refreshTimer) {
        clearTimeout(state.refreshTimer);
        state.refreshTimer = undefined;
      }
    }
    if (partitionKey === null || this.disposed || this.checkOffline()) return;

    const now = this.now();
    const record = this.store.read(partitionKey, now);
    const state = this.partitions.get(partitionKey) ?? (record ? this.getOrCreatePartition(partitionKey) : undefined);
    if (!state) return;

    if (!state.refreshTimer) {
      this.armRefreshTimer(partitionKey, state);
    }
    if (record && !state.cutoffTimer) {
      this.armCutoffTimer(partitionKey, state, record);
    }
  }

  private hmacKey(parts: readonly string[]): string {
    return this.store.hmacKey(parts);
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
      const codexRoute = buildCodexOAuthRouteFromToken({
        store: this.store,
        baseUrl: effectiveBase,
        modelId: model.id,
        accessToken: token,
      });
      if (!codexRoute) return undefined;

      if (
        hasConflictingRoutingOrAuthHeaders(model.headers, token, codexRoute.accountId)
        || hasConflictingRoutingOrAuthHeaders(resolvedAuth.headers, token, codexRoute.accountId)
        || hasConflictingRoutingOrAuthHeaders(options?.runtimeHeaders, token, codexRoute.accountId)
      ) {
        return undefined;
      }

      return codexRoute;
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
    const now = this.now();
    const record = this.store.read(partitionKey, now);
    if (!record) return ["default"];

    const age = now - record.fetchedAt;
    if (age < 0) return ["default"];
    if (this.checkOffline()) {
      // Offline mode only uses still-fresh in-memory snapshots (no grace extension offline).
      if (age >= CATALOG_FRESH_MS) return ["default"];
    } else if (age >= CATALOG_GRACE_CUTOFF_MS) {
      return ["default"];
    }
    return record.snapshot.models.get(modelId) ?? ["default"];
  }

  isFresh(partitionKey: string): boolean {
    const now = this.now();
    const record = this.store.read(partitionKey, now);
    if (!record) return false;
    const age = now - record.fetchedAt;
    return age >= 0 && age < CATALOG_FRESH_MS;
  }

  /** Whether a fresh or weak-network-grace in-memory snapshot is currently usable. */
  hasUsableSnapshot(partitionKey: string): boolean {
    const now = this.now();
    const record = this.store.read(partitionKey, now);
    if (!record) return false;
    const age = now - record.fetchedAt;
    if (age < 0) return false;
    return this.checkOffline() ? age < CATALOG_FRESH_MS : age < CATALOG_GRACE_CUTOFF_MS;
  }

  /**
   * Kick off an early read-only catalog GET for a pre-verified default route without
   * marking the partition active or arming background retry timers before session_start
   * authoritatively adopts or invalidates it.
   */
  startSpeculativePrefetch(route: VerifiedSubscriptionRoute): void {
    if (this.disposed || this.checkOffline()) return;
    if (this.activePartitionKey === undefined) {
      this.activePartitionKey = null;
    }
    if (this.isFresh(route.partitionKey)) return;
    const state = this.getOrCreatePartition(route.partitionKey);
    if (state.inFlight) return;
    void this.startFetch(route, state);
  }

  /**
   * Look up confirmed tiers for `route` using mode-specific wait and backoff rules:
   * - `background`: non-blocking, honors backoff.
   * - `interactive`: bypasses backoff (still reuses fresh snapshots), waits until settled.
   * - `foreground`: honors backoff (still joins in-flight), caps cold wait to `FOREGROUND_COLD_WAIT_MS`.
   */
  async lookupCatalog(
    route: VerifiedSubscriptionRoute,
    options: CatalogLookupOptions,
  ): Promise<CatalogLookupResult> {
    let waitMs: number;
    let signal: AbortSignal | undefined;
    if (options.mode === "background") {
      waitMs = 0;
    } else if (options.mode === "interactive") {
      waitMs = Number.POSITIVE_INFINITY;
      signal = options.signal;
    } else {
      waitMs = this.hasUsableSnapshot(route.partitionKey) ? 0 : FOREGROUND_COLD_WAIT_MS;
      signal = options.signal;
    }
    return this.executeLookup(route, {
      force: options.force,
      bypassBackoff: options.mode === "interactive",
      waitMs,
      signal,
    });
  }

  /** Compatibility wrapper: ensure catalog is fresh (or trigger background refresh); returns confirmed tiers. */
  async ensureCatalog(
    route: VerifiedSubscriptionRoute,
    options?: { force?: boolean; wait?: boolean },
  ): Promise<readonly ServiceTier[]> {
    const result = await this.executeLookup(route, {
      force: options?.force,
      bypassBackoff: false,
      waitMs: options?.wait === false ? 0 : Number.POSITIVE_INFINITY,
    });
    return result.tiers;
  }

  private async executeLookup(
    route: VerifiedSubscriptionRoute,
    opts: {
      readonly force?: boolean;
      readonly bypassBackoff: boolean;
      readonly waitMs: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<CatalogLookupResult> {
    if (this.disposed) {
      return { tiers: ["default"], outcome: "pending" };
    }
    const state = this.getOrCreatePartition(route.partitionKey);
    state.lastRoute = route;
    state.unattendedRetries = 0;

    const now = this.now();
    const record = this.store.read(route.partitionKey, now);
    if (!opts.force && record && now - record.fetchedAt >= 0 && now - record.fetchedAt < CATALOG_FRESH_MS) {
      return {
        tiers: record.snapshot.models.get(route.modelId) ?? ["default"],
        outcome: "confirmed",
      };
    }

    if (this.checkOffline()) {
      return this.classifyPartition(route.partitionKey, route.modelId, state);
    }

    let promise: Promise<void>;
    if (state.inFlight) {
      promise = state.inFlight;
    } else if (!opts.force && !opts.bypassBackoff && now < state.nextRetryAt) {
      if (!state.refreshTimer) {
        this.armRefreshTimer(route.partitionKey, state);
      }
      return this.classifyPartition(route.partitionKey, route.modelId, state);
    } else {
      promise = this.startFetch(route, state);
    }

    if (opts.waitMs > 0) {
      await this.awaitWithBudget(promise, opts.waitMs, opts.signal);
    } else {
      void promise;
    }
    return this.classifyPartition(route.partitionKey, route.modelId, state);
  }

  private classifyPartition(
    partitionKey: string,
    modelId: string,
    state: CatalogPartitionState,
  ): CatalogLookupResult {
    const now = this.now();
    const record = this.store.read(partitionKey, now);
    const offline = this.checkOffline();
    if (record) {
      const age = now - record.fetchedAt;
      if (age >= 0 && (offline ? age < CATALOG_FRESH_MS : age < CATALOG_GRACE_CUTOFF_MS)) {
        return {
          tiers: record.snapshot.models.get(modelId) ?? ["default"],
          outcome: age < CATALOG_FRESH_MS ? "confirmed" : "grace",
        };
      }
    }
    if (offline) {
      return { tiers: ["default"], outcome: "offline" };
    }
    if (state.inFlight) {
      return { tiers: ["default"], outcome: "pending" };
    }
    if (state.lastFailure === "rejected") {
      return { tiers: ["default"], outcome: "rejected" };
    }
    return { tiers: ["default"], outcome: "transient-failure" };
  }

  private async awaitWithBudget(
    promise: Promise<void>,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (waitMs <= 0 || signal?.aborted || this.disposed) return;
    if (!Number.isFinite(waitMs) && !signal) {
      await promise;
      return;
    }

    await new Promise<void>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = () => {
        if (done) return;
        done = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener("abort", finish);
        this.activeWaitCleanups.delete(finish);
        resolve();
      };

      this.activeWaitCleanups.add(finish);

      if (Number.isFinite(waitMs) && waitMs > 0) {
        timer = setTimeout(finish, Math.min(waitMs, MAX_SAFE_TIMEOUT_MS));
        timer.unref?.();
      }
      if (signal) {
        if (signal.aborted) {
          finish();
          return;
        }
        signal.addEventListener("abort", finish, { once: true });
      }
      void promise.then(finish, finish);
    });
  }

  /**
   * Perform at most one early catalog verification per 15-minute window
   * (used when Codex echoes `default` for an accelerated request).
   */
  verifyDefaultEcho(route: VerifiedSubscriptionRoute): void {
    if (this.disposed || this.checkOffline()) return;
    const now = this.now();
    const record = this.store.read(route.partitionKey, now);
    if (!record) return;
    if (!this.store.markEarlyCheck(route.partitionKey, record.fetchedAt)) return;
    const state = this.getOrCreatePartition(route.partitionKey);
    state.lastRoute = route;
    void this.startFetch(route, state, { preserveEarlyQuota: true });
  }

  invalidatePartition(partitionKey: string): void {
    const state = this.partitions.get(partitionKey);
    if (state) {
      this.clearFetchHandles(state, new CatalogAbortReason("invalidated"));
      this.clearTimers(state);
      this.partitions.delete(partitionKey);
    }
    this.store.evict(partitionKey, this);
  }

  /** Clean up all per-session handles, timers, and in-flight fetches without clearing the shared store. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeEviction();
    for (const cleanup of [...this.activeWaitCleanups]) {
      cleanup();
    }
    this.activeWaitCleanups.clear();
    for (const state of this.partitions.values()) {
      this.clearFetchHandles(state, new CatalogAbortReason("disposed"));
      this.clearTimers(state);
    }
    this.partitions.clear();
    this.activePartitionKey = null;
  }

  private getOrCreatePartition(partitionKey: string): CatalogPartitionState {
    let state = this.partitions.get(partitionKey);
    if (!state) {
      state = {
        partitionKey,
        failureCount: 0,
        nextRetryAt: 0,
        unattendedRetries: 0,
      };
      this.partitions.set(partitionKey, state);
    }
    return state;
  }

  private isStateLive(partitionKey: string, state: CatalogPartitionState): boolean {
    return !this.disposed && this.partitions.get(partitionKey) === state;
  }

  private clearFetchHandles(state: CatalogPartitionState, reason?: CatalogAbortReason): void {
    if (state.inFlightTimeout) {
      clearTimeout(state.inFlightTimeout);
      state.inFlightTimeout = undefined;
    }
    if (state.inFlightAbort) {
      const abort = state.inFlightAbort;
      state.inFlightAbort = undefined;
      abort.abort(reason);
    }
    state.inFlight = undefined;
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

  private armRefreshTimer(partitionKey: string, state: CatalogPartitionState): void {
    if (state.refreshTimer) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = undefined;
    }
    if (!this.isStateLive(partitionKey, state) || this.checkOffline()) return;
    if (this.activePartitionKey !== undefined && this.activePartitionKey !== partitionKey) return;

    const now = this.now();
    const record = this.store.read(partitionKey, now);
    let targetAt: number | undefined;

    if (record) {
      const cutoffAt = record.fetchedAt + CATALOG_GRACE_CUTOFF_MS;
      const warmTarget = Math.max(record.fetchedAt + CATALOG_FRESH_MS, state.nextRetryAt);
      if (warmTarget < cutoffAt) {
        targetAt = warmTarget;
      }
    }

    if (targetAt === undefined) {
      if (
        state.lastFailure !== "transient"
        || state.nextRetryAt === 0
        || !state.lastRoute
        || state.unattendedRetries >= MAX_UNATTENDED_COLD_RETRIES
      ) {
        return;
      }
      targetAt = state.nextRetryAt;
    }

    const delay = Math.min(Math.max(0, targetAt - now), MAX_SAFE_TIMEOUT_MS);
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = undefined;
      void this.triggerScheduledRefresh(partitionKey, state);
    }, delay);
    state.refreshTimer.unref?.();
  }

  private armCutoffTimer(partitionKey: string, state: CatalogPartitionState, record: CatalogSnapshotRecord): void {
    if (state.cutoffTimer) {
      clearTimeout(state.cutoffTimer);
      state.cutoffTimer = undefined;
    }
    if (!this.isStateLive(partitionKey, state) || this.checkOffline()) return;

    const cutoffRemaining = Math.min(
      Math.max(0, record.fetchedAt + CATALOG_GRACE_CUTOFF_MS - this.now()),
      MAX_SAFE_TIMEOUT_MS,
    );
    state.cutoffTimer = setTimeout(() => {
      state.cutoffTimer = undefined;
      if (state.refreshTimer) {
        clearTimeout(state.refreshTimer);
        state.refreshTimer = undefined;
      }
      if (!this.isStateLive(partitionKey, state)) return;
      // Trigger lazy expiry eviction in store before notifying UI.
      this.store.read(partitionKey, this.now());
      this.onUpdate?.();
      if (state.lastFailure === "transient" && !this.checkOffline()) {
        this.armRefreshTimer(partitionKey, state);
      }
    }, cutoffRemaining);
    state.cutoffTimer.unref?.();
  }

  private triggerScheduledRefresh(partitionKey: string, state: CatalogPartitionState): Promise<void> {
    if (state.scheduledRefreshInFlight) return state.scheduledRefreshInFlight;
    const run = (async () => {
      if (!this.isStateLive(partitionKey, state) || this.checkOffline() || !state.lastRoute) return;
      if (this.activePartitionKey !== undefined && this.activePartitionKey !== partitionKey) return;
      const nowBefore = this.now();
      if (nowBefore < state.nextRetryAt) {
        this.armRefreshTimer(partitionKey, state);
        return;
      }
      const isColdBefore = !this.hasUsableSnapshot(partitionKey);
      if (isColdBefore && state.unattendedRetries >= MAX_UNATTENDED_COLD_RETRIES) return;

      let routeToUse: VerifiedSubscriptionRoute | undefined = state.lastRoute;
      if (this.validateRouteForRefresh) {
        const beforeVersion = this.store.getCommittedVersion(partitionKey);
        try {
          routeToUse = await this.validateRouteForRefresh(state.lastRoute);
        } catch {
          routeToUse = undefined;
        }
        if (!routeToUse || routeToUse.partitionKey !== partitionKey) return;
        if (!this.isStateLive(partitionKey, state) || this.checkOffline()) return;
        const afterVersion = this.store.getCommittedVersion(partitionKey);
        if (
          afterVersion.clearEpoch !== beforeVersion.clearEpoch
          || afterVersion.committedSeq !== beforeVersion.committedSeq
        ) {
          return;
        }
        if (this.activePartitionKey !== undefined && this.activePartitionKey !== partitionKey) return;
        const nowAfter = this.now();
        if (nowAfter < state.nextRetryAt) {
          this.armRefreshTimer(partitionKey, state);
          return;
        }
      }

      if (!this.hasUsableSnapshot(partitionKey)) {
        if (state.unattendedRetries >= MAX_UNATTENDED_COLD_RETRIES) return;
        state.unattendedRetries += 1;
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

  private armLifecycleTimers(partitionKey: string, state: CatalogPartitionState, record: CatalogSnapshotRecord): void {
    this.clearTimers(state);
    if (!this.isStateLive(partitionKey, state) || this.checkOffline()) return;
    this.armRefreshTimer(partitionKey, state);
    this.armCutoffTimer(partitionKey, state, record);
  }

  private startFetch(
    route: VerifiedSubscriptionRoute,
    state: CatalogPartitionState,
    opts?: { preserveEarlyQuota?: boolean },
  ): Promise<void> {
    if (!this.isStateLive(route.partitionKey, state) || this.checkOffline()) {
      return Promise.resolve();
    }
    if (state.inFlight) return state.inFlight;
    state.lastRoute = route;
    if (state.refreshTimer) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = undefined;
    }

    const fence = this.store.captureFence();
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(new CatalogAbortReason("timeout")),
      CATALOG_FETCH_TIMEOUT_MS,
    );
    timeoutId.unref?.();
    state.inFlightAbort = controller;
    state.inFlightTimeout = timeoutId;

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

    let run: Promise<void> | undefined;
    run = (async (): Promise<void> => {
      try {
        const response = await this.fetchImpl(url, {
          method: "GET",
          headers,
          redirect: "manual",
          signal: controller.signal,
        });
        if (!this.isStateLive(route.partitionKey, state)) {
          return;
        }

        // Redirects and non-transient client errors (400/401/403/404/422 etc.) immediately evict cached entitlements.
        if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
          this.evictPartition(route.partitionKey, state, fence);
          return;
        }

        if (!response.ok) {
          if (response.status === 408 || response.status === 429 || response.status >= 500) {
            this.recordTransientFailure(route.partitionKey, state, fence);
            return;
          }
          this.evictPartition(route.partitionKey, state, fence);
          return;
        }

        const text = await readBoundedText(response, CATALOG_MAX_BYTES);
        if (!this.isStateLive(route.partitionKey, state)) {
          return;
        }
        if (!text) {
          this.evictPartition(route.partitionKey, state, fence);
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          this.evictPartition(route.partitionKey, state, fence);
          return;
        }

        const decoded = route.kind === "codex-oauth"
          ? decodeCodexCatalog(parsed)
          : decodeDirectCatalog(parsed);
        if (!decoded) {
          this.evictPartition(route.partitionKey, state, fence);
          return;
        }

        const fetchedAt = this.now();
        const record: CatalogSnapshotRecord = {
          snapshot: decoded,
          fetchedAt,
          earlyCheckUsedWindowFetchedAt: opts?.preserveEarlyQuota ? fetchedAt : undefined,
        };
        const written = this.store.writeIfCurrent(route.partitionKey, record, fence, fetchedAt);
        if (!written) {
          // A newer response, eviction, or clear superseded this response; do not overwrite newer state.
          this.onUpdate?.();
          return;
        }

        state.failureCount = 0;
        state.nextRetryAt = 0;
        state.lastFailure = undefined;
        state.unattendedRetries = 0;
        this.armLifecycleTimers(route.partitionKey, state, record);
        this.onUpdate?.();
      } catch {
        if (!this.isStateLive(route.partitionKey, state)) {
          return;
        }
        const reason = controller.signal.reason;
        if (reason instanceof CatalogAbortReason && reason.kind !== "timeout") {
          return;
        }
        this.recordTransientFailure(route.partitionKey, state, fence);
      } finally {
        clearTimeout(timeoutId);
        if (state.inFlightTimeout === timeoutId) {
          state.inFlightTimeout = undefined;
        }
        if (state.inFlightAbort === controller) {
          state.inFlightAbort = undefined;
        }
        if (state.inFlight === run) {
          state.inFlight = undefined;
        }
      }
    })();

    state.inFlight = run;
    return run;
  }

  private evictPartition(partitionKey: string, state: CatalogPartitionState, fence: StoreWriteFence): void {
    const evicted = this.store.evictIfCurrent(partitionKey, fence, this);
    if (!evicted) {
      this.onUpdate?.();
      return;
    }
    state.failureCount = 0;
    state.nextRetryAt = 0;
    state.lastFailure = "rejected";
    state.unattendedRetries = 0;
    this.clearTimers(state);
    this.onUpdate?.();
  }

  private recordTransientFailure(
    partitionKey: string,
    state: CatalogPartitionState,
    fence: StoreWriteFence,
  ): void {
    if (!this.isStateLive(partitionKey, state) || !this.store.isFenceCurrent(partitionKey, fence)) return;
    const idx = Math.min(state.failureCount, BACKOFF_STEPS_MS.length - 1);
    const delay = BACKOFF_STEPS_MS[idx]!;
    state.failureCount += 1;
    const now = this.now();
    state.nextRetryAt = now + delay;
    state.lastFailure = "transient";

    // Single unified refresh/retry timer handles both warm grace retries and bounded cold-start retries.
    if (state.lastRoute && !this.checkOffline()) {
      this.armRefreshTimer(partitionKey, state);
    }
  }
}
