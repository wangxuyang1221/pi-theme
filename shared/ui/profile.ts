import {
  VERSION,
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  sessionEntryToContextMessages,
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { bindingText } from "./keybinding-hints.js";
import { registerTerminalTitleSpinner } from "./terminal-title.js";
import { registerWorking } from "./working-session.js";
import { createContextUsageReader } from "./context-usage.js";
import type { Component } from "@earendil-works/pi-tui";
import type { ProfileEditor } from "./profile-editor.js";
import {
  INLINE_SKILLS_ANNOUNCE,
  INLINE_SKILLS_PROBE,
  type InlineSkillsHandle,
  type InlineSkillsProbePayload,
  type InlineSkillsSkin,
} from "./skill-mentions.js";
import {
  DEFAULT_SPEED_ICON_STYLE,
  SERVICE_TIER_ANNOUNCE,
  SERVICE_TIER_PROBE,
  normalizeIconStyle,
  type ServiceTierProbePayload,
  type SpeedHandleV1,
} from "./service-tier.js";
import type { HeaderOptions, FooterOptions } from "./ui-options.js";
import type { ToolFactories, ToolRenderServices } from "./native-tools.js";
import type { ActivatedDeferredProfile, DeferredProfileOptions } from "./profile-deferred.js";
import type { WorkingView } from "./working-session.js";

type Footer = Component & { setBranchSubscription(unsubscribe: () => void): void; dispose(): void };
export type DeferredProfileActivator = (
  pi: ExtensionAPI,
  options: DeferredProfileOptions,
  getCurrentKeybindings: () => KeybindingsManager | undefined,
) => ActivatedDeferredProfile;

interface Profile {
  themeName: string;
  Header: new (options: HeaderOptions) => Component;
  Editor: new (...args: ConstructorParameters<typeof ProfileEditor>) => ProfileEditor;
  Footer: new (options: FooterOptions) => Footer;
  working: WorkingView;
  activateDeferred: DeferredProfileActivator;
  hiddenThinkingLabel?: (toggleKey: string) => string;
  inlineSkillsSkin?: InlineSkillsSkin;
}

function hasSessionHistory(ctx: ExtensionContext): boolean {
  if (ctx.mode !== "tui") return false;
  try {
    const entries = ctx.sessionManager?.buildContextEntries?.();
    if (!Array.isArray(entries) || entries.length === 0) return false;
    // Pi seeds fresh sessions (including --no-session) with metadata entries like
    // model_change and thinking_level_change; only actual context messages need deferred tools.
    return entries.some((entry) => sessionEntryToContextMessages(entry).length > 0);
  } catch {
    return true;
  }
}

function registerLazyNativeToolShell(
  pi: ExtensionAPI,
  base: ToolDefinition,
  ensureDeferred: () => ActivatedDeferredProfile,
): void {
  const name = base.name;
  pi.registerTool({
    ...base,
    renderShell: "self",
    execute(toolCallId, params, signal, onUpdate, ctx) {
      return ensureDeferred().tools.get(name)!.execute(toolCallId, params, signal, onUpdate, ctx);
    },
    renderCall(args, theme, context) {
      return ensureDeferred().tools.get(name)!.renderCall!(args, theme, context);
    },
    renderResult(result, options, theme, context) {
      return ensureDeferred().tools.get(name)!.renderResult!(result, options, theme, context);
    },
  });
}

function applyProfileTheme(
  ctx: ExtensionContext,
  notifyUnavailable: boolean,
  targetName: string,
): boolean {
  if (ctx.ui.theme.name === targetName) return true;
  const profileTheme = ctx.ui.getTheme(targetName);
  if (!profileTheme) {
    if (notifyUnavailable) {
      ctx.ui.notify(`Profile theme unavailable: ${targetName}`, "warning");
    }
    return false;
  }
  const themeResult = ctx.ui.setTheme(profileTheme);
  if (!themeResult.success) {
    if (notifyUnavailable) {
      ctx.ui.notify(`Profile theme unavailable: ${themeResult.error ?? "unknown error"}`, "warning");
    }
    return false;
  }
  return true;
}

/** SDK callers must explicitly supply non-file execution settings or custom factories. */
export interface UiOptions {
  toolFactories?: ToolFactories;
  getExecutionOptions?: ToolRenderServices["getExecutionOptions"];
}

export function registerProfile(pi: ExtensionAPI, profile: Profile, options: UiOptions): void {
  let currentKeybindings: KeybindingsManager | undefined;
  const installTitleSpinner = registerTerminalTitleSpinner(pi);
  const installWorking = registerWorking(pi, profile.working);

  const getCurrentKeybindings = () => currentKeybindings;
  let deferred: ActivatedDeferredProfile | undefined;
  let pendingSessionStart: { event: unknown; ctx: ExtensionContext } | undefined;

  const ensureDeferred = (): ActivatedDeferredProfile => {
    if (!deferred) {
      deferred = profile.activateDeferred(pi, options, getCurrentKeybindings);
      if (pendingSessionStart) {
        const replay = pendingSessionStart;
        pendingSessionStart = undefined;
        deferred.emit("session_start", replay.event, replay.ctx);
      }
    }
    return deferred;
  };

  // When custom SDK/test tool factories are injected, activate immediately so factory
  // invocation counts and custom schemas match synchronous registration identically.
  if (options.toolFactories) {
    const activated = ensureDeferred();
    for (const tool of activated.tools.values()) {
      pi.registerTool(tool);
    }
  } else {
    const cwd = process.cwd();
    registerLazyNativeToolShell(pi, createReadToolDefinition(cwd) as unknown as ToolDefinition, ensureDeferred);
    registerLazyNativeToolShell(pi, createEditToolDefinition(cwd) as unknown as ToolDefinition, ensureDeferred);
    registerLazyNativeToolShell(pi, createWriteToolDefinition(cwd) as unknown as ToolDefinition, ensureDeferred);
    registerLazyNativeToolShell(pi, createBashToolDefinition(cwd) as unknown as ToolDefinition, ensureDeferred);
  }

  if (typeof pi.registerToolRenderer === "function") {
    pi.registerToolRenderer((toolName, next) => ensureDeferred().resolveToolRenderer(toolName, next));
    pi.registerCommand("inspect", {
      description: "Inspect the latest codemode execution on this branch",
      handler: async (args, ctx) => {
        await ensureDeferred().runCommand("inspect", args, ctx);
      },
    });
  }

  pi.on("session_start", (event, ctx) => {
    if (deferred) {
      pendingSessionStart = undefined;
      deferred.emit("session_start", event, ctx);
    } else if (hasSessionHistory(ctx)) {
      pendingSessionStart = undefined;
      ensureDeferred().emit("session_start", event, ctx);
    } else {
      pendingSessionStart = { event, ctx };
    }
  });
  pi.on("session_tree", (event, ctx) => {
    if (deferred || hasSessionHistory(ctx)) {
      ensureDeferred().emit("session_tree", event, ctx);
    } else {
      pendingSessionStart = { event, ctx };
    }
  });
  pi.on("session_compact", (event, ctx) => {
    if (deferred || hasSessionHistory(ctx)) {
      ensureDeferred().emit("session_compact", event, ctx);
    } else {
      pendingSessionStart = { event, ctx };
    }
  });
  pi.on("session_shutdown", (event, ctx) => {
    pendingSessionStart = undefined;
    deferred?.emit("session_shutdown", event, ctx);
  });
  pi.on("message_start", (event, ctx) => {
    if (ctx?.mode === "tui") ensureDeferred().emit("message_start", event, ctx);
  });
  pi.on("message_update", (event, ctx) => {
    if (ctx?.mode === "tui") ensureDeferred().emit("message_update", event, ctx);
  });
  pi.on("message_end", (event, ctx) => {
    if (ctx?.mode === "tui") ensureDeferred().emit("message_end", event, ctx);
  });
  pi.on("tool_execution_start", (event, ctx) => {
    if (ctx?.mode === "tui") ensureDeferred().emit("tool_execution_start", event, ctx);
  });
  pi.on("tool_execution_update", (event, ctx) => {
    if (ctx?.mode === "tui") ensureDeferred().emit("tool_execution_update", event, ctx);
  });
  pi.on("tool_execution_end", (event, ctx) => {
    if (ctx?.mode === "tui") ensureDeferred().emit("tool_execution_end", event, ctx);
  });

  let currentModelId: string | undefined;
  let activeHeader: Component | undefined;
  let activeEditor: ProfileEditor | undefined;
  let activeFooter: Footer | undefined;
  let activeTui: { requestRender(): void } | undefined;
  let currentBranch: string | null = null;
  let inlineSkillsHandle: InlineSkillsHandle | undefined;
  let unsubscribeInlineSkillsStyle: (() => void) | undefined;
  let unregisterInlineSkillsSkin: (() => void) | undefined;
  let speedHandle: SpeedHandleV1 | undefined;
  let unsubscribeSpeed: (() => void) | undefined;

  const clearSpeedBinding = (): void => {
    unsubscribeSpeed?.();
    unsubscribeSpeed = undefined;
    speedHandle = undefined;
  };

  const isValidSpeedHandle = (candidate: unknown): candidate is SpeedHandleV1 => (
    typeof candidate === "object"
    && candidate !== null
    && (candidate as SpeedHandleV1).protocol === 1
    && typeof (candidate as SpeedHandleV1).getActive === "function"
    && typeof (candidate as SpeedHandleV1).subscribe === "function"
  );

  const bindSpeedHandle = (candidate: unknown): void => {
    if (!isValidSpeedHandle(candidate) || candidate === speedHandle) return;
    clearSpeedBinding();
    speedHandle = candidate;
    unsubscribeSpeed = candidate.subscribe(() => {
      activeFooter?.invalidate();
      activeTui?.requestRender();
    });
    activeFooter?.invalidate();
    activeTui?.requestRender();
  };

  pi.events?.on(SERVICE_TIER_ANNOUNCE, (payload) => {
    bindSpeedHandle(payload);
  });

  const probeSpeedHandle = (): void => {
    if (!pi.events) return;
    const payload: ServiceTierProbePayload = { protocol: 1 };
    pi.events.emit(SERVICE_TIER_PROBE, payload);
    bindSpeedHandle(payload.handle);
  };

  const clearInlineSkillsBinding = (): void => {
    unsubscribeInlineSkillsStyle?.();
    unregisterInlineSkillsSkin?.();
    unsubscribeInlineSkillsStyle = undefined;
    unregisterInlineSkillsSkin = undefined;
    inlineSkillsHandle = undefined;
  };

  const bindInlineSkillsHandle = (handle: InlineSkillsHandle | undefined): void => {
    if (!handle || handle.protocol !== 1 || handle === inlineSkillsHandle) return;
    clearInlineSkillsBinding();
    inlineSkillsHandle = handle;
    if (profile.inlineSkillsSkin) {
      unregisterInlineSkillsSkin = handle.registerSkin(profile.inlineSkillsSkin);
    }
    unsubscribeInlineSkillsStyle = handle.onStyleChange(() => {
      activeEditor?.invalidate();
      activeTui?.requestRender();
    });
    activeEditor?.invalidate();
    activeTui?.requestRender();
  };

  pi.events?.on(INLINE_SKILLS_ANNOUNCE, (payload) => {
    bindInlineSkillsHandle(payload as InlineSkillsHandle | undefined);
  });

  const probeInlineSkillsHandle = (): void => {
    if (!pi.events) return;
    const payload: InlineSkillsProbePayload = { protocol: 1 };
    pi.events.emit(INLINE_SKILLS_PROBE, payload);
    bindInlineSkillsHandle(payload.handle);
  };

  pi.registerMarkdownTransformer((markdown, context) => {
    const prepared =
      context.messageType === "user" && inlineSkillsHandle?.formatUserMarkdown
        ? inlineSkillsHandle.formatUserMarkdown(markdown, context.messageId)
        : markdown;
    return ensureDeferred().transformMarkdown(prepared, context);
  });

  pi.on("model_select", (event) => {
    currentModelId = event.model.id;
    activeHeader?.invalidate();
    activeEditor?.invalidate();
    activeFooter?.invalidate();
    activeTui?.requestRender();
  });

  pi.on("thinking_level_select", () => {
    activeHeader?.invalidate();
    activeEditor?.invalidate();
    activeFooter?.invalidate();
    activeTui?.requestRender();
  });

  // Pi calls setRegisteredThemes() and then themeController.applyFromSettings()
  // after session_start and all resources_discover handlers on resume/new/fork/reload,
  // resetting in-memory extension themes back to settings. Detecting the host theme
  // registry refresh distinguishes host applyFromSettings() from earlier sibling theme
  // overrides and unrelated invalidations without fixed timeouts or editor coupling.
  let pendingThemeRestore: {
    ctx: ExtensionContext;
    sessionToken: number;
    registeredBefore: Theme;
    disarmHandle?: ReturnType<typeof setImmediate>;
  } | undefined;
  let sessionToken = 0;
  let keybindingSessionToken = 0;

  const clearPendingThemeRestore = (): void => {
    if (pendingThemeRestore?.disarmHandle !== undefined) {
      clearImmediate(pendingThemeRestore.disarmHandle);
    }
    pendingThemeRestore = undefined;
  };

  const hasHostRefreshedThemes = (pending: NonNullable<typeof pendingThemeRestore>): boolean => (
    pending.ctx.ui.getTheme(profile.themeName) !== pending.registeredBefore
  );

  const schedulePostRebindDisarm = (targetToken: number): void => {
    const pending = pendingThemeRestore;
    if (
      !pending
      || pending.sessionToken !== targetToken
      || sessionToken !== targetToken
      || pending.disarmHandle !== undefined
      || !hasHostRefreshedThemes(pending)
    ) {
      return;
    }
    if (pending.ctx.ui.theme.name !== profile.themeName) {
      clearPendingThemeRestore();
      return;
    }
    pending.disarmHandle = setImmediate(() => {
      if (pendingThemeRestore?.sessionToken === targetToken) {
        clearPendingThemeRestore();
      }
    });
    pending.disarmHandle.unref?.();
  };

  pi.on("session_shutdown", () => {
    sessionToken++;
    keybindingSessionToken++;
    currentKeybindings = undefined;
    clearPendingThemeRestore();
    clearInlineSkillsBinding();
    clearSpeedBinding();
    activeHeader = undefined;
    activeEditor = undefined;
    activeFooter = undefined;
    activeTui = undefined;
  });

  pi.on("session_start", (event, ctx) => {
    clearPendingThemeRestore();
    sessionToken++;
    keybindingSessionToken++;
    currentKeybindings = undefined;
    if (ctx.mode !== "tui") return;

    const currentSessionToken = sessionToken;
    const currentKeybindingToken = keybindingSessionToken;
    let sessionKeybindings: KeybindingsManager | undefined;
    let lastHiddenThinkingLabel: string | undefined;
    const syncHiddenThinkingLabel = (force = false): void => {
      if (keybindingSessionToken !== currentKeybindingToken) return;
      if (!profile.hiddenThinkingLabel) {
        if (force) ctx.ui.setHiddenThinkingLabel?.(undefined);
        return;
      }
      const next = profile.hiddenThinkingLabel(bindingText(sessionKeybindings, "app.thinking.toggle"));
      if (!force && next === lastHiddenThinkingLabel) return;
      lastHiddenThinkingLabel = next;
      ctx.ui.setHiddenThinkingLabel?.(next);
    };

    currentModelId = ctx.model?.id;
    const themeApplied = applyProfileTheme(ctx, true, profile.themeName);
    syncHiddenThinkingLabel(true);

    if (event.reason !== "startup" && themeApplied) {
      const registeredBefore = ctx.ui.getTheme(profile.themeName);
      if (registeredBefore && ctx.ui.getTheme(profile.themeName) === registeredBefore) {
        pendingThemeRestore = {
          ctx,
          sessionToken: currentSessionToken,
          registeredBefore,
        };
      }
    }

    // Pi reloads keybindings in place after session_start and before setupAutocompleteProvider().
    // Keep label synchronization independent of theme restoration state.
    if (event.reason !== "startup") {
      ctx.ui.addAutocompleteProvider?.((provider) => {
        schedulePostRebindDisarm(currentSessionToken);
        syncHiddenThinkingLabel();
        return provider;
      });
    }

    const getTheme = () => ctx.ui.theme;
    const getModelId = () => currentModelId;
    const getThinkingLevel = () => pi.getThinkingLevel();
    const readContextUsage = createContextUsageReader(ctx);
    const getSessionKeybindings = () => (keybindingSessionToken === currentKeybindingToken ? sessionKeybindings : undefined);

    ctx.ui.setHeader(() => {
      activeHeader = new profile.Header({
        version: VERSION,
        cwd: ctx.cwd,
        home: process.env.HOME,
        getModelId,
        getThinkingLevel,
        getBranch: () => currentBranch,
        getKeybindings: getSessionKeybindings,
        getTheme,
      });
      return activeHeader;
    });

    ctx.ui.setEditorComponent((tui, editorTheme, keybindings) => {
      activeTui = tui;
      if (keybindingSessionToken === currentKeybindingToken) {
        sessionKeybindings = keybindings;
        currentKeybindings = keybindings;
        syncHiddenThinkingLabel();
      }
      probeInlineSkillsHandle();
      activeHeader?.invalidate();
      activeFooter?.invalidate();
      activeEditor = new profile.Editor(
        tui,
        editorTheme,
        keybindings,
        getTheme,
        () => { void ensureDeferred().copyLastReply(ctx); },
        () => {
          activeFooter?.invalidate();
          tui.requestRender();
        },
        {
          getThinkingLevel,
          getContextUsage: readContextUsage,
          getInlineSkillsHandle: () => inlineSkillsHandle,
          inlineSkillsSkin: profile.inlineSkillsSkin,
        },
      );
      return activeEditor;
    });

    const working = installWorking(ctx, () => bindingText(getSessionKeybindings(), "app.interrupt", { shortEscape: true }));
    ctx.ui.setFooter((tui, _theme, footerData) => {
      activeTui = tui;
      probeSpeedHandle();
      currentBranch = footerData.getGitBranch();
      activeHeader?.invalidate();
      const footer = new profile.Footer({
        cwd: ctx.cwd,
        home: process.env.HOME,
        getModelId,
        getThinkingLevel,
        getContextUsage: readContextUsage,
        getBranch: () => footerData.getGitBranch(),
        getExtensionStatuses: () => footerData.getExtensionStatuses(),
        getSpeed: () => {
          const tier = speedHandle?.getActive();
          if (!tier) return undefined;
          const style = normalizeIconStyle(speedHandle?.getIconStyle?.() ?? DEFAULT_SPEED_ICON_STYLE);
          return { tier, iconStyle: style };
        },
        getRate: () => working?.activity.label(),
        isBashMode: () => activeEditor?.isBashDraft() ?? false,
        getComposerLayout: () => activeEditor?.getComposerLayout(),
        getKeybindings: getSessionKeybindings,
        getTheme,
      });
      activeFooter = footer;
      footer.setBranchSubscription(footerData.onBranchChange(() => {
        currentBranch = footerData.getGitBranch();
        activeHeader?.invalidate();
        footer.invalidate();
        tui.requestRender();
      }));
      const trackedFooter = {
        render: (width: number) => footer.render(width),
        invalidate: () => {
          footer.invalidate();
          const pending = pendingThemeRestore;
          if (
            !pending
            || pending.sessionToken !== currentSessionToken
            || sessionToken !== currentSessionToken
          ) {
            return;
          }
          const refreshed = hasHostRefreshedThemes(pending);
          if (!refreshed) {
            if (pending.ctx.ui.theme.name !== profile.themeName) {
              clearPendingThemeRestore();
            }
            return;
          }
          const targetCtx = pending.ctx;
          clearPendingThemeRestore();
          if (targetCtx.ui.theme.name === profile.themeName) return;
          queueMicrotask(() => {
            if (sessionToken !== currentSessionToken) return;
            applyProfileTheme(targetCtx, false, profile.themeName);
          });
        },
        dispose: () => {
          if (sessionToken === currentSessionToken) {
            sessionToken++;
            clearPendingThemeRestore();
          }
          footer.dispose();
        },
      };
      return working ? working.bind(trackedFooter, tui) : trackedFooter;
    });

    installTitleSpinner(ctx);
    ctx.ui.setWorkingVisible(false);
  });
}
