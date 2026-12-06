import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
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
import { CatalogManager, type VerifiedSubscriptionRoute } from "./catalog.js";
import { isActiveTier, parseCliServiceTier, parseCommandTier, resolvePolicy, tightenCap } from "./policy.js";
import { RequestController } from "./request.js";
import { loadFastModeSettings, saveFastModeDesired, type SettingsStoreOptions } from "./settings.js";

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

    const effectiveDesired = (): ServiceTier => cliOverride ?? persistedDesired;

    const catalog: CatalogManager = new CatalogManager({
      fetchImpl: options.fetchImpl,
      now: options.now,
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
          || model.id !== staleRoute.modelId
          || !requestController.ensureInstalledForProvider(model.provider)
        ) {
          return undefined;
        }
        return catalog.resolveRoute(model, ctx.modelRegistry);
      },
    });

    const requestController = new RequestController({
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
      opts?: { wait?: boolean; forceCatalog?: boolean },
    ): Promise<VerifiedSubscriptionRoute | undefined> {
      const myEpoch = sessionEpoch;
      if (
        !model
        || !catalog.isEligibleSubscriptionModel(model, ctx.modelRegistry)
        || !requestController.ensureInstalledForProvider(model.provider)
      ) {
        if (myEpoch === sessionEpoch) {
          currentRoute = undefined;
          catalog.setActivePartition(null);
          recomputeAndPublish();
        }
        return undefined;
      }

      const route = await catalog.resolveRoute(model, ctx.modelRegistry);
      if (myEpoch !== sessionEpoch) return undefined;

      const selectedNow = activeCtx?.model;
      if (!selectedNow || selectedNow.provider !== model.provider || selectedNow.api !== model.api || selectedNow.id !== model.id) {
        return undefined;
      }

      if (!route) {
        currentRoute = undefined;
        catalog.setActivePartition(null);
        recomputeAndPublish();
        return undefined;
      }

      const previousPartition = currentRoute?.partitionKey;
      currentRoute = route;
      catalog.setActivePartition(route.partitionKey);
      if (previousPartition && previousPartition !== route.partitionKey) {
        recomputeAndPublish();
      }

      await catalog.ensureCatalog(route, {
        force: opts?.forceCatalog,
        wait: opts?.wait ?? false,
      });

      // Re-verify session epoch, active model, provider ownership, and live account partition after awaiting network.
      if (myEpoch !== sessionEpoch) return undefined;
      const modelAfter = activeCtx?.model;
      if (
        !modelAfter
        || modelAfter.provider !== route.provider
        || modelAfter.api !== route.api
        || modelAfter.id !== route.modelId
        || currentRoute?.partitionKey !== route.partitionKey
        || !requestController.ensureInstalledForProvider(route.provider)
      ) {
        return undefined;
      }

      if (opts?.wait) {
        const liveRoute = await catalog.resolveRoute(modelAfter, ctx.modelRegistry);
        if (myEpoch !== sessionEpoch || !isSameModel(activeCtx?.model, modelAfter)) return undefined;
        if (!liveRoute || liveRoute.partitionKey !== route.partitionKey) {
          currentRoute = liveRoute;
          catalog.setActivePartition(liveRoute?.partitionKey ?? null);
          recomputeAndPublish();
          return undefined;
        }
      }

      recomputeAndPublish();
      return route;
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
      const route = await refreshRouteAndCatalog(ctx, startModel, { wait: true });
      if (startEpoch !== sessionEpoch || !isSameModel(activeCtx?.model, startModel)) return;

      const policy = getCurrentPolicy(route);
      if (!route || policy.choices.length <= 1) {
        ctx.ui.notify("Fast mode is unavailable for this model.", "info");
        return;
      }

      const rows = policy.choices.map((tier) => ({
        tier,
        label: formatSpeedMenuLabel(tier, tier === policy.active, iconStyle),
      }));

      const picked = await ctx.ui.select("Speed", rows.map((row) => row.label));
      if (!picked || startEpoch !== sessionEpoch) return;

      // Re-verify target account, model, and confirmed choices after picker closes.
      const recheckedRoute = await refreshRouteAndCatalog(ctx, activeCtx?.model, { wait: false });
      if (!recheckedRoute || recheckedRoute.partitionKey !== route.partitionKey || recheckedRoute.modelId !== route.modelId) {
        return;
      }
      const hit = rows.find((row) => row.label === picked);
      if (!hit) return;
      const recheckedPolicy = getCurrentPolicy(recheckedRoute);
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
          const route = await refreshRouteAndCatalog(ctx, startModel, { wait: true });
          if (startEpoch !== sessionEpoch || !isSameModel(activeCtx?.model, startModel)) return;
          const policy = getCurrentPolicy(route);
          if (!route || policy.choices.length <= 1) {
            if (ctx.hasUI) ctx.ui.notify("Fast mode is unavailable for this model.", "info");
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

        const route = await refreshRouteAndCatalog(ctx, startModel, { wait: true });
        if (startEpoch !== sessionEpoch || !isSameModel(activeCtx?.model, startModel)) return;
        if (!route || currentRoute?.partitionKey !== route.partitionKey) {
          if (ctx.hasUI && !route) ctx.ui.notify("Fast mode is unavailable for this model.", "info");
          return;
        }
        const policy = getCurrentPolicy(route);
        if (!policy.choices.includes(target)) {
          if (ctx.hasUI) ctx.ui.notify("Fast mode is unavailable for this model.", "info");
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
      requestController.clearForegroundTurn();
      requestController.resetWarmingTracking();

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
      void refreshRouteAndCatalog(ctx, ctx.model, { wait: false });
    });

    pi.on("model_select", (event, ctx) => {
      activeCtx = ctx;
      currentRoute = undefined;
      catalog.setActivePartition(null);
      externalOverrideHidden = false;
      requestController.resetWarmingTracking();
      recomputeAndPublish();
      void refreshRouteAndCatalog(ctx, event.model, { wait: false });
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
        requestController.clearForegroundTurn();
        requestController.resetWarmingTracking();
        if (currentRoute) {
          currentRoute = undefined;
          catalog.setActivePartition(null);
          recomputeAndPublish();
          notifySubscribers();
        }
        return;
      }
      if (!requestController.ensureInstalledForProvider(model.provider)) {
        requestController.clearForegroundTurn();
        requestController.resetWarmingTracking();
        if (currentRoute) {
          currentRoute = undefined;
          catalog.setActivePartition(null);
          recomputeAndPublish();
          notifySubscribers();
        }
        return;
      }
      requestController.armForegroundTurn({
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
        requestController.clearForegroundTurn();
      }
    });

    pi.on("turn_end", () => {
      requestController.clearForegroundTurn();
    });

    pi.on("cache_warming_decision", () => {
      if (requestController.shouldStopCacheWarming()) {
        return { action: "stop" };
      }
      return undefined;
    });

    pi.on("session_shutdown", () => {
      sessionEpoch += 1;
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

      requestController.uninstallAll();
      catalog.dispose();
      sessionCaps.clear();
      activeCtx = undefined;
    });
  };
}

export default createFastModeExtension();
