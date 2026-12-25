import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import {
  DEFAULT_SPEED_ICON_STYLE,
  SERVICE_TIER_ANNOUNCE,
  SERVICE_TIER_PROBE,
  SERVICE_TIER_STATUS_KEY,
  formatSpeedMenuLabel,
  paintStockSpeedBadge,
  type ActiveServiceTier,
  type ServiceTier,
  type ServiceTierProbePayload,
  type SpeedHandleV1,
  type SpeedIconStyle,
} from "../../../shared/ui/service-tier.js";
import {
  CATALOG_STORE_MAX_PARTITIONS,
  CatalogManager,
  CatalogSnapshotStore,
  type CatalogOutcome,
  type VerifiedSubscriptionRoute,
} from "./catalog.js";
import { loadDeferred } from "./deferred-entry.js";
import { isActiveTier, parseCliServiceTier, parseCommandTier, resolvePolicy, tightenCap } from "./policy.js";
import type { RequestController } from "./request.js";
import { loadFastModeSettings, saveFastModeDesired, type SettingsStoreOptions } from "./settings.js";

const INTERACTIVE_SLOW_HINT_MS = 1_500;
const SESSION_REPLACEMENT_REASONS: ReadonlySet<string> = new Set(["new", "resume", "fork"]);
const UNAVAILABLE_MESSAGE = "Fast mode is unavailable for this model.";
const CHECK_FAILED_MESSAGE = "Couldn't check Fast mode availability. Try again in a moment.";
const CHECKING_MESSAGE = "Checking Fast mode availability…";

type RouteRefreshResult =
  | { readonly status: "stale" }
  | { readonly status: "ineligible" }
  | {
      readonly status: "ready";
      readonly route: VerifiedSubscriptionRoute;
      readonly outcome: CatalogOutcome;
    };

export interface FastModeExtensionOptions {
  settings?: SettingsStoreOptions;
  fetchImpl?: typeof fetch;
  now?: () => number;
  isOffline?: () => boolean;
  builtinProvidersLoader?: () => ReturnType<typeof import("@earendil-works/pi-ai/providers/all").builtinProviders>;
  getStdoutColumns?: () => number | undefined;
}

function capKey(partitionKey: string, modelId: string): string {
  return `${partitionKey}\0${modelId}`;
}

export function createFastModeExtension(options: FastModeExtensionOptions = {}) {
  // Factory-scoped in-memory snapshot store: reused across /new, /resume, /fork in the same
  // process/cwd, cleared on quit/reload, and isolated across independent test factory calls.
  const catalogStore = new CatalogSnapshotStore({
    now: options.now,
    maxPartitions: CATALOG_STORE_MAX_PARTITIONS,
  });

  return function fastModeExtension(pi: ExtensionAPI): void {
    // Synchronous owner election on the shared host event bus so duplicate installs stay idle.
    const probe: ServiceTierProbePayload = { protocol: 1 };
    pi.events.emit(SERVICE_TIER_PROBE, probe);
    if (probe.handle) {
      let warned = false;
      pi.on("session_start", (_event, ctx) => {
        if (!warned && ctx.hasUI) {
          warned = true;
          ctx.ui.notify("Duplicate fast-mode extension detected; second instance staying idle.", "warning");
        }
      });
      return;
    }

    const initialSettings = loadFastModeSettings(options.settings);
    let persistedDesired: ServiceTier = initialSettings.desired;
    let iconStyle: SpeedIconStyle = initialSettings.iconStyle;
    let cliOverride: ServiceTier | undefined;
    let cliInvalidWarned = false;

    let activeCtx: ExtensionContext | undefined;
    let currentRoute: VerifiedSubscriptionRoute | undefined;
    let activeTier: ActiveServiceTier | undefined;
    let externalOverrideHidden = false;
    let sessionEpoch = 0;
    let lastNativeStatus: string | undefined;
    let resizeCleanup: (() => void) | undefined;

    const sessionCaps = new Map<string, ServiceTier>();
    const listeners = new Set<() => void>();
    const slowHintCleanups = new Set<() => void>();
    const installedProviders = new Map<string, Provider>();
    let cachedBuiltins: Map<string, Provider> | undefined;

    const effectiveDesired = (): ServiceTier => cliOverride ?? persistedDesired;

    let requestController: RequestController | undefined;
    const getRequestController = (): RequestController => {
      if (!requestController) {
        const { RequestController: Controller } = loadDeferred();
        requestController = new Controller({
          pi,
          catalog,
          getModelRegistry: () => activeCtx?.modelRegistry,
          getSelectedModel: () => activeCtx?.model,
          getDesired: effectiveDesired,
          getSessionCap: (partitionKey, modelId) => sessionCaps.get(capKey(partitionKey, modelId)),
          setSessionCap: (partitionKey, modelId, cap) => {
            const key = capKey(partitionKey, modelId);
            const tightened = tightenCap(sessionCaps.get(key), cap);
            sessionCaps.set(key, tightened);
            recomputeAndPublish();
          },
          setExternalOverrideHidden: (hidden) => {
            if (externalOverrideHidden !== hidden) {
              externalOverrideHidden = hidden;
              recomputeAndPublish();
            }
          },
          onRouteResolved: (route) => {
            if (
              currentRoute?.partitionKey !== route?.partitionKey
              || currentRoute?.modelId !== route?.modelId
              || currentRoute?.provider !== route?.provider
            ) {
              currentRoute = route;
              catalog.setActivePartition(route?.partitionKey ?? null);
              recomputeAndPublish();
              notifySubscribers();
            }
          },
          getEpoch: () => sessionEpoch,
          builtinProvidersLoader: options.builtinProvidersLoader,
        });
      }
      return requestController;
    };

    // Keep provider ownership checks and thin wrapper registration in runtime.cjs so
    // session_start never instantiates RequestController (deferred.cjs) before a turn starts.
    const ensureInstalledForProvider = (providerId: string): boolean => {
      if (providerId !== "openai-codex" && providerId !== "openai") return false;
      const registry = activeCtx?.modelRegistry;
      if (!registry) return false;
      if (registry.getRegisteredProviderConfig(providerId)) return false;

      const existingWrapped = installedProviders.get(providerId);
      const activeNative = registry.getRegisteredNativeProvider(providerId);
      if (existingWrapped) {
        return activeNative === existingWrapped;
      }
      if (activeNative) return false;

      if (!cachedBuiltins) {
        const loader = options.builtinProvidersLoader ?? builtinProviders;
        cachedBuiltins = new Map(loader().map((provider) => [provider.id, provider]));
      }
      const base = cachedBuiltins.get(providerId);
      if (!base) return false;

      const wrapped: Provider = {
        ...base,
        streamSimple: (model, context, streamOptions) =>
          getRequestController().handleStreamSimple(base, model, context, streamOptions),
      };
      pi.registerProvider(wrapped);
      installedProviders.set(providerId, wrapped);
      return true;
    };

    const uninstallInstalledProviders = (): void => {
      const registry = activeCtx?.modelRegistry;
      for (const [providerId, wrapped] of installedProviders.entries()) {
        if (!registry || registry.getRegisteredNativeProvider(providerId) === wrapped) {
          pi.unregisterProvider(providerId);
        }
      }
      installedProviders.clear();
    };

    const catalog: CatalogManager = new CatalogManager({
      store: catalogStore,
      fetchImpl: options.fetchImpl,
      isOffline: options.isOffline,
      onUpdate: () => recomputeAndPublish(),
      validateRouteForRefresh: async (staleRoute): Promise<VerifiedSubscriptionRoute | undefined> => {
        const ctx = activeCtx;
        const model = ctx?.model;
        if (
          !ctx
          || !model
          || model.provider !== staleRoute.provider
          || model.api !== staleRoute.api
          || !ensureInstalledForProvider(model.provider)
        ) {
          return undefined;
        }
        return catalog.resolveRoute(model, ctx.modelRegistry);
      },
    });

    const handle: SpeedHandleV1 = {
      protocol: 1,
      getActive: () => (externalOverrideHidden ? undefined : activeTier),
      getIconStyle: () => iconStyle,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };

    pi.events.on(SERVICE_TIER_PROBE, (payload) => {
      const envelope = payload as ServiceTierProbePayload | undefined;
      if (envelope && envelope.protocol === 1 && !envelope.handle) {
        envelope.handle = handle;
      }
    });

    function getCurrentPolicy(route: VerifiedSubscriptionRoute | undefined): {
      choices: readonly ServiceTier[];
      active: ServiceTier;
    } {
      if (!route) return { choices: ["default"], active: "default" };
      const confirmedTiers = catalog.getConfirmedTiers(route.partitionKey, route.modelId);
      const sessionCap = sessionCaps.get(capKey(route.partitionKey, route.modelId));
      return resolvePolicy({
        desired: effectiveDesired(),
        confirmedTiers,
        sessionCap,
      });
    }

    function publishNativeStatus(): void {
      if (activeCtx?.mode !== "tui") return;
      const shown = externalOverrideHidden ? undefined : activeTier;
      const columns = options.getStdoutColumns ? options.getStdoutColumns() : process.stdout.columns;
      const nextText = shown ? paintStockSpeedBadge(shown, columns, iconStyle) : undefined;
      if (nextText !== lastNativeStatus) {
        lastNativeStatus = nextText;
        activeCtx.ui.setStatus(SERVICE_TIER_STATUS_KEY, nextText);
      }
    }

    function notifySubscribers(): void {
      for (const listener of listeners) {
        try {
          listener();
        } catch {
          // Isolate UI subscriber failures.
        }
      }
    }

    function recomputeAndPublish(): void {
      const ctx = activeCtx;
      const model = ctx?.model;
      const routeMatches = Boolean(
        currentRoute
        && model
        && currentRoute.provider === model.provider
        && currentRoute.api === model.api
        && currentRoute.modelId === model.id,
      );
      const policy = getCurrentPolicy(routeMatches ? currentRoute : undefined);
      const nextActive: ActiveServiceTier | undefined = isActiveTier(policy.active) ? policy.active : undefined;

      const changed = nextActive !== activeTier;
      activeTier = nextActive;
      publishNativeStatus();
      if (changed || externalOverrideHidden) {
        notifySubscribers();
      }
    }

    async function refreshRouteAndCatalog(
      ctx: ExtensionContext,
      model: Model<Api> | undefined,
      opts: { mode: "background" | "interactive"; forceCatalog?: boolean },
    ): Promise<RouteRefreshResult> {
      const myEpoch = sessionEpoch;
      if (
        !model
        || !catalog.isEligibleSubscriptionModel(model, ctx.modelRegistry)
        || !ensureInstalledForProvider(model.provider)
      ) {
        if (myEpoch === sessionEpoch) {
          currentRoute = undefined;
          catalog.setActivePartition(null);
          recomputeAndPublish();
        }
        return myEpoch === sessionEpoch ? { status: "ineligible" } : { status: "stale" };
      }

      const route = await catalog.resolveRoute(model, ctx.modelRegistry);
      if (myEpoch !== sessionEpoch) return { status: "stale" };

      const selectedNow = activeCtx?.model;
      if (!selectedNow || !isSameModel(selectedNow, model)) {
        return { status: "stale" };
      }

      if (!route) {
        currentRoute = undefined;
        catalog.setActivePartition(null);
        recomputeAndPublish();
        return { status: "ineligible" };
      }

      currentRoute = route;
      catalog.setActivePartition(route.partitionKey);
      // Paint immediately if the shared store already holds a usable snapshot for this partition.
      recomputeAndPublish();

      const lookup = await catalog.lookupCatalog(route, {
        mode: opts.mode,
        force: opts.forceCatalog,
      });

      // Re-verify session epoch, active model, provider ownership, and live account partition after awaiting network.
      if (myEpoch !== sessionEpoch) return { status: "stale" };
      const modelAfter = activeCtx?.model;
      if (
        !modelAfter
        || !isSameModel(modelAfter, model)
        || currentRoute?.partitionKey !== route.partitionKey
        || !ensureInstalledForProvider(route.provider)
      ) {
        return { status: "stale" };
      }

      if (opts.mode === "interactive") {
        const liveRoute = await catalog.resolveRoute(modelAfter, ctx.modelRegistry);
        if (myEpoch !== sessionEpoch || !isSameModel(activeCtx?.model, modelAfter)) {
          return { status: "stale" };
        }
        if (!liveRoute || liveRoute.partitionKey !== route.partitionKey) {
          currentRoute = liveRoute;
          catalog.setActivePartition(liveRoute?.partitionKey ?? null);
          recomputeAndPublish();
          return { status: "stale" };
        }
      }

      recomputeAndPublish();
      return { status: "ready", route, outcome: lookup.outcome };
    }

    function notifyUnavailable(ctx: ExtensionContext, refresh: RouteRefreshResult): void {
      if (!ctx.hasUI || refresh.status === "stale") return;
      const transient = refresh.status === "ready"
        && (refresh.outcome === "transient-failure" || refresh.outcome === "pending");
      ctx.ui.notify(transient ? CHECK_FAILED_MESSAGE : UNAVAILABLE_MESSAGE, transient ? "warning" : "info");
    }

    async function withSlowHint<T>(
      ctx: ExtensionContext,
      startEpoch: number,
      startModel: Model<Api> | undefined,
      promise: Promise<T>,
    ): Promise<T> {
      if (!ctx.hasUI) return promise;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        slowHintCleanups.delete(cleanup);
      };
      slowHintCleanups.add(cleanup);
      timer = setTimeout(() => {
        timer = undefined;
        slowHintCleanups.delete(cleanup);
        if (settled || startEpoch !== sessionEpoch || !isSameModel(activeCtx?.model, startModel) || !ctx.hasUI) {
          return;
        }
        ctx.ui.notify(CHECKING_MESSAGE, "info");
      }, INTERACTIVE_SLOW_HINT_MS);
      timer.unref?.();
      try {
        return await promise;
      } finally {
        cleanup();
      }
    }

    function applyCliFlag(ctx: ExtensionContext): void {
      const raw = pi.getFlag("service-tier");
      if (typeof raw !== "string" || raw.trim().length === 0) {
        cliOverride = undefined;
        return;
      }
      const parsed = parseCliServiceTier(raw);
      if (!parsed) {
        cliOverride = "default";
        if (!cliInvalidWarned && ctx.hasUI) {
          cliInvalidWarned = true;
          ctx.ui.notify(`Invalid --service-tier value "${raw}". Using default.`, "warning");
        }
        return;
      }
      cliOverride = parsed;
    }

    function persistSelection(target: ServiceTier, ctx: ExtensionContext): boolean {
      const saved = saveFastModeDesired(target, options.settings);
      if (!saved.ok) {
        if (ctx.hasUI) ctx.ui.notify("Could not save speed.", "error");
        return false;
      }
      cliOverride = undefined;
      persistedDesired = saved.settings.desired;
      iconStyle = saved.settings.iconStyle;
      externalOverrideHidden = false;
      recomputeAndPublish();
      notifySubscribers();
      return true;
    }

    function isSameModel(a: Model<Api> | undefined, b: Model<Api> | undefined): boolean {
      if (!a || !b) return a === b;
      return a.provider === b.provider && a.api === b.api && a.id === b.id;
    }

    async function openSpeedPicker(ctx: ExtensionCommandContext | ExtensionContext): Promise<void> {
      if (!ctx.hasUI) return;
      const startEpoch = sessionEpoch;
      const startModel = ctx.model;
      const refresh = await withSlowHint(
        ctx,
        startEpoch,
        startModel,
        refreshRouteAndCatalog(ctx, startModel, { mode: "interactive" }),
      );
      if (refresh.status === "stale" || startEpoch !== sessionEpoch || !isSameModel(activeCtx?.model, startModel)) {
        return;
      }

      if (refresh.status !== "ready" || (refresh.outcome !== "confirmed" && refresh.outcome !== "grace")) {
        notifyUnavailable(ctx, refresh);
        return;
      }

      const { route } = refresh;
      const policy = getCurrentPolicy(route);
      if (policy.choices.length <= 1) {
        notifyUnavailable(ctx, refresh);
        return;
      }

      const rows = policy.choices.map((tier) => ({
        tier,
        label: formatSpeedMenuLabel(tier, tier === policy.active, iconStyle),
      }));

      const picked = await ctx.ui.select("Speed", rows.map((row) => row.label));
      if (!picked || startEpoch !== sessionEpoch) return;

      // Re-verify target account, model, and confirmed choices after picker closes.
      const rechecked = await refreshRouteAndCatalog(ctx, activeCtx?.model, { mode: "background" });
      if (
        rechecked.status !== "ready"
        || rechecked.route.partitionKey !== route.partitionKey
        || rechecked.route.modelId !== route.modelId
      ) {
        return;
      }
      const hit = rows.find((row) => row.label === picked);
      if (!hit) return;
      const recheckedPolicy = getCurrentPolicy(rechecked.route);
      if (!recheckedPolicy.choices.includes(hit.tier)) {
        return;
      }

      persistSelection(hit.tier, ctx);
    }

    pi.registerFlag("service-tier", {
      description: "Temporary speed tier override for this run (default, priority, ultrafast)",
      type: "string",
    });

    if (initialSettings.shortcut) {
      pi.registerShortcut(initialSettings.shortcut as KeyId, {
        description: "Select speed tier",
        handler: async (ctx) => {
          await openSpeedPicker(ctx);
        },
      });
    }

    pi.registerCommand("fast", {
      description: "Select speed tier for ChatGPT subscription models",
      getArgumentCompletions: (argumentPrefix) => {
        if (/\s/.test(argumentPrefix.trimStart())) return null;
        const policy = getCurrentPolicy(currentRoute);
        const candidates: Array<{ value: string; label: string; description: string }> = [
          { value: "off", label: "off", description: "Standard" },
        ];
        if (policy.choices.includes("priority")) {
          candidates.push({ value: "fast", label: "fast", description: formatSpeedMenuLabel("priority", false, iconStyle) });
        }
        if (policy.choices.includes("ultrafast")) {
          candidates.push({ value: "ultra", label: "ultra", description: formatSpeedMenuLabel("ultrafast", false, iconStyle) });
        }
        candidates.push({ value: "status", label: "status", description: "Show current speed tier" });

        const q = argumentPrefix.trim().toLowerCase();
        if (!q) return candidates;
        const matches = candidates.filter((item) => item.value.startsWith(q));
        if (matches.length === 0) return null;
        if (matches.length === 1 && matches[0]!.value === q) return null;
        return matches;
      },
      handler: async (args, ctx) => {
        const trimmed = args.trim();
        if (!trimmed) {
          await openSpeedPicker(ctx);
          return;
        }
        const parts = trimmed.split(/\s+/);
        if (parts.length > 1) {
          if (ctx.hasUI) ctx.ui.notify("Usage: /fast [off|fast|ultra|status]", "warning");
          return;
        }
        const startEpoch = sessionEpoch;
        const startModel = ctx.model;
        const arg = parts[0]!.toLowerCase();
        if (arg === "status") {
          const refresh = await withSlowHint(
            ctx,
            startEpoch,
            startModel,
            refreshRouteAndCatalog(ctx, startModel, { mode: "interactive" }),
          );
          if (refresh.status === "stale" || startEpoch !== sessionEpoch || !isSameModel(activeCtx?.model, startModel)) {
            return;
          }
          if (refresh.status !== "ready" || (refresh.outcome !== "confirmed" && refresh.outcome !== "grace")) {
            notifyUnavailable(ctx, refresh);
            return;
          }
          const policy = getCurrentPolicy(refresh.route);
          if (policy.choices.length <= 1) {
            notifyUnavailable(ctx, refresh);
            return;
          }
          if (ctx.hasUI) {
            ctx.ui.notify(formatSpeedMenuLabel(policy.active, false, iconStyle), "info");
          }
          return;
        }

        const target = parseCommandTier(arg);
        if (!target) {
          if (ctx.hasUI) ctx.ui.notify("Usage: /fast [off|fast|ultra|status]", "warning");
          return;
        }

        if (target === "default") {
          persistSelection("default", ctx);
          return;
        }

        const refresh = await withSlowHint(
          ctx,
          startEpoch,
          startModel,
          refreshRouteAndCatalog(ctx, startModel, { mode: "interactive" }),
        );
        if (refresh.status === "stale" || startEpoch !== sessionEpoch || !isSameModel(activeCtx?.model, startModel)) {
          return;
        }
        if (refresh.status !== "ready" || (refresh.outcome !== "confirmed" && refresh.outcome !== "grace")) {
          notifyUnavailable(ctx, refresh);
          return;
        }
        if (currentRoute?.partitionKey !== refresh.route.partitionKey) {
          return;
        }
        const policy = getCurrentPolicy(refresh.route);
        if (!policy.choices.includes(target)) {
          notifyUnavailable(ctx, refresh);
          return;
        }
        persistSelection(target, ctx);
      },
    });

    pi.on("session_start", (_event, ctx) => {
      sessionEpoch += 1;
      activeCtx = ctx;
      currentRoute = undefined;
      catalog.setActivePartition(null);
      externalOverrideHidden = false;
      requestController?.clearForegroundTurn();
      requestController?.resetWarmingTracking();

      const reloaded = loadFastModeSettings(options.settings);
      persistedDesired = reloaded.desired;
      iconStyle = reloaded.iconStyle ?? DEFAULT_SPEED_ICON_STYLE;
      applyCliFlag(ctx);

      if (ctx.mode === "tui" && !resizeCleanup && typeof process.stdout.on === "function") {
        const onResize = () => publishNativeStatus();
        process.stdout.on("resize", onResize);
        resizeCleanup = () => process.stdout.off("resize", onResize);
      }

      pi.events.emit(SERVICE_TIER_ANNOUNCE, handle);
      recomputeAndPublish();
      void refreshRouteAndCatalog(ctx, ctx.model, { mode: "background" });
    });

    pi.on("model_select", (event, ctx) => {
      activeCtx = ctx;
      currentRoute = undefined;
      catalog.setActivePartition(null);
      externalOverrideHidden = false;
      requestController?.resetWarmingTracking();
      recomputeAndPublish();
      void refreshRouteAndCatalog(ctx, event.model, { mode: "background" });
    });

    pi.on("turn_start", (_event, ctx) => {
      activeCtx = ctx;
      if (externalOverrideHidden) {
        externalOverrideHidden = false;
        recomputeAndPublish();
        notifySubscribers();
      }
      const model = ctx.model;
      if (!model) {
        requestController?.clearForegroundTurn();
        requestController?.resetWarmingTracking();
        if (currentRoute) {
          currentRoute = undefined;
          catalog.setActivePartition(null);
          recomputeAndPublish();
          notifySubscribers();
        }
        return;
      }
      if (!catalog.isEligibleSubscriptionModel(model, ctx.modelRegistry) || !ensureInstalledForProvider(model.provider)) {
        requestController?.clearForegroundTurn();
        requestController?.resetWarmingTracking();
        if (currentRoute) {
          currentRoute = undefined;
          catalog.setActivePartition(null);
          recomputeAndPublish();
          notifySubscribers();
        }
        return;
      }
      getRequestController().armForegroundTurn({
        epoch: sessionEpoch,
        provider: model.provider,
        api: model.api,
        modelId: model.id,
        sessionId: ctx.sessionManager.getSessionId(),
        signal: ctx.signal,
      });
    });

    pi.on("message_end", (event) => {
      if (event.message?.role === "assistant") {
        requestController?.clearForegroundTurn();
      }
    });

    pi.on("turn_end", () => {
      requestController?.clearForegroundTurn();
    });

    pi.on("cache_warming_decision", () => {
      if (requestController?.shouldStopCacheWarming()) {
        return { action: "stop" };
      }
      return undefined;
    });

    pi.on("session_shutdown", (event: SessionShutdownEvent | undefined) => {
      sessionEpoch += 1;
      for (const cleanup of [...slowHintCleanups]) {
        cleanup();
      }
      slowHintCleanups.clear();
      if (activeCtx?.mode === "tui") {
        activeCtx.ui.setStatus(SERVICE_TIER_STATUS_KEY, undefined);
      }
      resizeCleanup?.();
      resizeCleanup = undefined;
      lastNativeStatus = undefined;
      activeTier = undefined;
      currentRoute = undefined;
      externalOverrideHidden = false;
      notifySubscribers();

      uninstallInstalledProviders();
      requestController?.uninstallAll();
      catalog.dispose();
      if (!SESSION_REPLACEMENT_REASONS.has(String(event?.reason))) {
        catalogStore.clear();
      }
      sessionCaps.clear();
      activeCtx = undefined;
    });
  };
}

export default createFastModeExtension();
