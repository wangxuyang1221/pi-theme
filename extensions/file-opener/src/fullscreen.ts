import { randomBytes } from "node:crypto";
import type { TUI } from "@earendil-works/pi-tui";
import type { OpenPlan } from "./model.js";
import type { Markdown } from "@earendil-works/pi-tui";

export const FULLSCREEN_SCHEME = "pi-file-opener:";
export const DOUBLE_CLICK_CONFIRM_MS = 501;

interface FullscreenRendererInternal {
  readonly mode?: string;
  readonly children?: unknown[];
  openUrl?: (url: string) => void;
  lastClick?: { readonly timestamp?: number; readonly count?: number } | undefined;
  hasActiveSelection?: () => boolean;
}

export interface FullscreenScreens {
  readonly mode: "regular" | "fullscreen";
  readonly viewGeneration: number;
  readonly fullscreenHookActive: boolean;
  sync(): boolean;
  issue(owner: Markdown, plan: OpenPlan): string | undefined;
  revoke(owner: Markdown): void;
  revokeAll(): void;
  dispose(): void;
}

export interface BindScreensOptions {
  readonly now?: () => number;
  readonly doubleClickDelayMs?: number;
  readonly schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly cancelSchedule?: (handle: ReturnType<typeof setTimeout>) => void;
}

/**
 * Unwrap the underlying renderer instance behind Pi 1.11.0's `createInteractiveTuiReference` Proxy.
 * Direct `Reflect.get(tui, "openUrl")` returns a new wrapper closure on every access, so we obtain
 * the real receiver synchronously via a one-shot Symbol method that immediately deletes itself.
 */
export function unwrapRendererReceiver(tui: TUI): FullscreenRendererInternal | undefined {
  const key = Symbol("file-opener.receiver");
  try {
    const okSet = Reflect.set(tui as unknown as Record<symbol, unknown>, key, function (this: FullscreenRendererInternal) {
      Reflect.deleteProperty(this as unknown as Record<symbol, unknown>, key);
      return this;
    });
    if (!okSet) return undefined;
    const receiver = (tui as unknown as Record<symbol, (() => FullscreenRendererInternal) | undefined>)[key]?.();
    if (receiver && typeof receiver === "object") {
      Reflect.deleteProperty(receiver as unknown as Record<symbol, unknown>, key);
      return receiver;
    }
    return undefined;
  } catch {
    try {
      Reflect.deleteProperty(tui as unknown as Record<symbol, unknown>, key);
    } catch {
      // Best-effort cleanup.
    }
    return undefined;
  }
}

interface ActiveHook {
  readonly renderer: FullscreenRendererInternal;
  readonly ownDesc: PropertyDescriptor | undefined;
  readonly previousOpenUrl: ((url: string) => void) | undefined;
  readonly wrapper: (url: string) => void;
}

interface PendingClick {
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Manage regular <-> fullscreen mode transitions, per-instance `openUrl` interception,
 * opaque session-scoped URL issuance, and 501ms double-click word-selection protection.
 */
export function bindScreens(
  tui: TUI,
  onClick: (plan: OpenPlan) => void,
  onModeChange: () => void,
  options: BindScreensOptions = {},
): FullscreenScreens {
  const now = options.now ?? Date.now;
  const doubleClickDelayMs = options.doubleClickDelayMs ?? DOUBLE_CLICK_CONFIRM_MS;
  const schedule = options.schedule ?? ((fn, ms) => {
    const h = setTimeout(fn, ms);
    h.unref?.();
    return h;
  });
  const cancelSchedule = options.cancelSchedule ?? ((h) => clearTimeout(h));

  const sessionNonce = randomBytes(12).toString("hex");
  let nextOpaqueId = 1;
  let currentMode: "regular" | "fullscreen" = "regular";
  let viewGeneration = 0;
  let activeHook: ActiveHook | undefined;
  let lastChildrenRef: unknown[] | undefined;
  let disposed = false;

  const urlToPlan = new Map<string, { readonly owner: Markdown; readonly plan: OpenPlan; readonly generation: number }>();
  const ownerToUrls = new Map<Markdown, Map<string, string>>();
  const pendingClicks = new Set<PendingClick>();

  const cancelPendingClicks = (): void => {
    for (const pending of pendingClicks) {
      cancelSchedule(pending.timer);
    }
    pendingClicks.clear();
  };

  const restoreHook = (): void => {
    cancelPendingClicks();
    if (!activeHook) return;
    const { renderer, ownDesc, previousOpenUrl, wrapper } = activeHook;
    activeHook = undefined;
    try {
      const currentDesc = Object.getOwnPropertyDescriptor(renderer, "openUrl");
      if (currentDesc?.value === wrapper) {
        if (ownDesc) {
          Object.defineProperty(renderer, "openUrl", ownDesc);
        } else if (previousOpenUrl !== undefined) {
          renderer.openUrl = previousOpenUrl;
        } else {
          delete renderer.openUrl;
        }
      }
    } catch {
      // Preserve third-party or frozen property without throwing during teardown.
    }
  };

  const isHookStillOwned = (): boolean => {
    if (!activeHook) return false;
    try {
      return Object.getOwnPropertyDescriptor(activeHook.renderer, "openUrl")?.value === activeHook.wrapper;
    } catch {
      return false;
    }
  };

  const revokeAll = (): void => {
    cancelPendingClicks();
    urlToPlan.clear();
    ownerToUrls.clear();
  };

  const installFullscreenHook = (renderer: FullscreenRendererInternal): boolean => {
    const ownDesc = Object.getOwnPropertyDescriptor(renderer, "openUrl");
    if (ownDesc && !ownDesc.configurable && !ownDesc.writable) {
      return false;
    }
    const previousOpenUrl = typeof renderer.openUrl === "function" ? renderer.openUrl : undefined;

    const wrapper = (clickedUrl: string): void => {
      if (disposed) {
        if (previousOpenUrl) Reflect.apply(previousOpenUrl, renderer, [clickedUrl]);
        return;
      }

      if (clickedUrl.startsWith(`${FULLSCREEN_SCHEME}//`)) {
        const entry = urlToPlan.get(clickedUrl);
        if (!entry || entry.generation !== viewGeneration) {
          // Stale or forged private-scheme URI: reject silently, never pass to OS openBrowser.
          return;
        }

        const capturedLastClick = renderer.lastClick;
        const capturedGeneration = viewGeneration;
        const pressTs = typeof capturedLastClick?.timestamp === "number" ? capturedLastClick.timestamp : undefined;
        const waitMs = pressTs !== undefined
          ? Math.max(0, pressTs + doubleClickDelayMs - now())
          : doubleClickDelayMs;

        // Cancel any earlier unconfirmed click so rapid multi-clicks don't stack.
        cancelPendingClicks();

        const pending: PendingClick = {
          timer: schedule(() => {
            pendingClicks.delete(pending);
            if (disposed) return;
            if (viewGeneration !== capturedGeneration) return;
            if (!urlToPlan.has(clickedUrl)) return;
            if (renderer.lastClick !== capturedLastClick) return;
            if (renderer.hasActiveSelection?.() === true) return;
            onClick(entry.plan);
          }, waitMs),
        };
        pendingClicks.add(pending);
        return;
      }

      // Non-plugin URLs (`https://`, `mailto:`, native user/tool `file://`) pass through unchanged.
      if (previousOpenUrl) {
        Reflect.apply(previousOpenUrl, renderer, [clickedUrl]);
      }
    };

    try {
      Object.defineProperty(renderer, "openUrl", {
        value: wrapper,
        writable: true,
        enumerable: ownDesc ? ownDesc.enumerable : true,
        configurable: true,
      });
    } catch {
      return false;
    }

    activeHook = { renderer, ownDesc, previousOpenUrl, wrapper };
    return true;
  };

  const sync = (): boolean => {
    if (disposed) return false;
    const rawMode = (tui as unknown as FullscreenRendererInternal).mode;
    const nextMode: "regular" | "fullscreen" = rawMode === "fullscreen" ? "fullscreen" : "regular";
    const childrenRef = (tui as unknown as FullscreenRendererInternal).children;

    if (nextMode === "regular") {
      const changed = currentMode !== "regular" || activeHook !== undefined;
      if (changed) {
        restoreHook();
        revokeAll();
        currentMode = "regular";
        lastChildrenRef = childrenRef;
        viewGeneration++;
        onModeChange();
        return true;
      }
      lastChildrenRef = childrenRef;
      return false;
    }

    // Fullscreen mode: check whether renderer instance changed or hook was replaced/missing.
    const sameInstance = activeHook !== undefined && lastChildrenRef === childrenRef;
    if (sameInstance && isHookStillOwned()) {
      return false;
    }

    // If a third party replaced our hook on the same renderer, stop issuing internal URLs without overwriting them.
    if (sameInstance && activeHook && !isHookStillOwned()) {
      activeHook = undefined;
      revokeAll();
      viewGeneration++;
      onModeChange();
      return true;
    }

    const renderer = unwrapRendererReceiver(tui);
    const modeChanged = currentMode !== "fullscreen" || activeHook?.renderer !== renderer;

    if (activeHook && activeHook.renderer !== renderer) {
      restoreHook();
    }

    currentMode = "fullscreen";
    lastChildrenRef = childrenRef;

    if (renderer && renderer.mode === "fullscreen") {
      if (activeHook?.renderer !== renderer) {
        revokeAll();
        installFullscreenHook(renderer);
        viewGeneration++;
        onModeChange();
        return true;
      }
    } else if (modeChanged) {
      revokeAll();
      viewGeneration++;
      onModeChange();
      return true;
    }

    return false;
  };

  const planFingerprint = (plan: OpenPlan): string => {
    const actionKey = plan.action.kind === "uri"
      ? `uri:${plan.action.url}`
      : `exec:${plan.action.exe}\0${plan.action.argv.join("\0")}`;
    return `${plan.revision}\0${plan.file.real}\0${plan.file.id.dev}:${plan.file.id.ino}:${plan.file.id.mtimeNs}:${plan.file.id.size}\0${actionKey}`;
  };

  const issue = (owner: Markdown, plan: OpenPlan): string | undefined => {
    if (disposed || currentMode !== "fullscreen" || !isHookStillOwned()) {
      return undefined;
    }
    let perOwner = ownerToUrls.get(owner);
    if (!perOwner) {
      perOwner = new Map();
      ownerToUrls.set(owner, perOwner);
    }
    const key = planFingerprint(plan);
    const existing = perOwner.get(key);
    if (existing && urlToPlan.has(existing)) {
      return existing;
    }
    const url = `${FULLSCREEN_SCHEME}//${sessionNonce}/${viewGeneration}/${nextOpaqueId++}`;
    perOwner.set(key, url);
    urlToPlan.set(url, { owner, plan, generation: viewGeneration });
    return url;
  };

  const revoke = (owner: Markdown): void => {
    const perOwner = ownerToUrls.get(owner);
    if (!perOwner) return;
    for (const url of perOwner.values()) {
      urlToPlan.delete(url);
    }
    ownerToUrls.delete(owner);
  };

  sync();

  return {
    get mode() {
      return currentMode;
    },
    get viewGeneration() {
      return viewGeneration;
    },
    get fullscreenHookActive() {
      return currentMode === "fullscreen" && isHookStillOwned();
    },
    sync,
    issue,
    revoke,
    revokeAll,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      restoreHook();
      revokeAll();
    },
  };
}
