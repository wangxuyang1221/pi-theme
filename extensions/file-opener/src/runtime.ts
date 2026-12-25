import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getAgentDir, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities, type Component, type Markdown, type TUI } from "@earendil-works/pi-tui";
import type { DecorationLinks, LeafRange } from "./decoration.js";
import { loadDeferred } from "./deferred-entry.js";
import { bindScreens, type FullscreenScreens } from "./fullscreen.js";
import {
  err,
  ok,
  placeKey,
  type Dispose,
  type Hit,
  type MarkdownToken,
  type OpenPlan,
  type Reference,
  type Result,
  type RunInvocation,
  type Scope,
  type Settings,
} from "./model.js";
import {
  lexBody,
  mountTranscript,
  type AssistantBodyUpdate,
  type TranscriptPaintBridge,
} from "./pi-markdown.js";
import type { PickerSessionBridge } from "./picker.js";
import type { inspectTarget, TargetChecks } from "./targets.js";

const MAX_UNIQUE_PATHS_PER_SLOT = 256;
const WIDGET_KEY = "file-opener:binding";

const EMPTY_DECORATION: DecorationLinks = {
  auto: new WeakMap(),
  local: new Map(),
};

export interface RuntimeDeps {
  readonly getConfigPath?: () => string;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly now?: () => number;
  readonly run?: RunInvocation;
  readonly inspect?: typeof inspectTarget;
  readonly doubleClickDelayMs?: number;
}

interface SlotState {
  readonly md: Markdown;
  original: string;
  streaming: boolean;
  hasControlChars: boolean;
  slotRevision: number;
  sourceRefs: readonly Reference[];
  /** Keyed by `${ref.origin}\0${ref.raw}\0${ref.path}\0${placeKey(ref.place)}` -> latest verification result. */
  planByRefKey: Map<string, Result<OpenPlan>> | undefined;
  /** Cached parsed hits per displayed token tree (survives md.invalidate()). */
  displayHitsCache: WeakMap<readonly MarkdownToken[], readonly Hit[]>;
  /** Cached bound decoration keyed by (epoch, configRevision, viewGeneration, slotRevision, tokenTree). */
  boundCache: {
    readonly key: string;
    readonly tokens: readonly MarkdownToken[];
    readonly links: DecorationLinks;
  } | undefined;
}

function refKey(ref: Reference): string {
  return `${ref.origin}\0${ref.raw}\0${ref.path}\0${placeKey(ref.place)}`;
}

function isNoColorEnabled(): boolean {
  const value = process.env.NO_COLOR;
  return value !== undefined && value !== "";
}

function formatActivationError(result: { readonly reason: string; readonly detail?: string }): string {
  if (result.detail) return result.detail;
  switch (result.reason) {
    case "missing":
      return "File no longer exists.";
    case "notFile":
      return "Target is not a regular file.";
    case "unsafe":
      return "Target is blocked by safety policy.";
    case "editorRequired":
      return "Configure an explicit editor to open this file.";
    case "changed":
      return "File changed on disk; retry /open.";
    case "stale":
      return "Session or config changed; retry /open.";
    default:
      return "Failed to open file.";
  }
}

export class FileOpenerRuntime implements TranscriptPaintBridge, PickerSessionBridge {
  private ctx: ExtensionContext | undefined;
  private activeScope: Scope | undefined;
  private activeEpoch = 0;
  private configRevision = 0;
  private configReady = false;
  private settings: Settings | undefined;
  private configBrokenDetail: string | undefined;
  private checks: TargetChecks | undefined;
  private abortController = new AbortController();
  private tui: TUI | undefined;
  private screens: FullscreenScreens | undefined;
  private unmountTranscript: Dispose | undefined;
  private slots = new Map<Markdown, SlotState>();
  private streamingCount = 0;
  private initialScanInProgress = false;
  private initialScanPendingSlots = new Set<SlotState>();
  private warnedCliOnlyRegular = false;
  private warnedMountFailure = false;
  private disposed = false;
  private pendingConfigTimer: ReturnType<typeof setImmediate> | undefined;
  private pendingConfigPromise: { epoch: number; promise: Promise<void> } | undefined;

  private readonly getConfigPathOverride: (() => string) | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly home: string;
  private readonly now: () => number;
  private readonly runFn: RunInvocation | undefined;
  private readonly inspectOverride: typeof inspectTarget | undefined;
  private readonly doubleClickDelayMs: number | undefined;

  constructor(deps: RuntimeDeps = {}) {
    this.getConfigPathOverride = deps.getConfigPath;
    this.platform = deps.platform ?? process.platform;
    this.home = deps.home ?? homedir();
    this.now = deps.now ?? Date.now;
    this.runFn = deps.run;
    this.inspectOverride = deps.inspect;
    this.doubleClickDelayMs = deps.doubleClickDelayMs;
  }

  private getConfigPath(): string {
    return this.getConfigPathOverride ? this.getConfigPathOverride() : join(getAgentDir(), "file-opener.json");
  }

  private getInspectFn(): typeof inspectTarget {
    return this.inspectOverride ?? loadDeferred().inspectTarget;
  }

  private ensureScope(): Scope {
    if (!this.activeScope) {
      this.activeScope = this.makeScope(this.ctx ? this.resolveSessionCwd(this.ctx) : process.cwd());
    }
    return this.activeScope;
  }

  private ensureChecks(): TargetChecks {
    if (!this.checks) {
      this.checks = loadDeferred().createTargetChecks(this.getInspectFn(), this.ensureScope(), this.now);
    }
    return this.checks;
  }

  private ensureSettings(): Settings {
    if (!this.settings) {
      this.settings = loadDeferred().defaultSettings(this.getConfigPath(), this.configRevision, false);
    }
    return this.settings;
  }

  get scope(): Scope {
    return this.ensureScope();
  }

  get epoch(): number {
    return this.activeEpoch;
  }

  get isStreaming(): boolean {
    return this.streamingCount > 0;
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  private makeScope(cwd: string): Scope {
    return {
      cwd: resolve(cwd),
      home: this.home,
      platform: this.platform,
      pathExt: loadDeferred().defaultPathExt(this.platform),
    };
  }

  private resolveSessionCwd(ctx: ExtensionContext): string {
    try {
      const mgrCwd = ctx.sessionManager.getCwd();
      if (typeof mgrCwd === "string" && mgrCwd.length > 0) return mgrCwd;
    } catch {
      // Fall back to ctx.cwd when sessionManager does not expose a cwd.
    }
    return ctx.cwd;
  }

  private isSessionActive(epoch: number): boolean {
    return !this.disposed && this.ctx !== undefined && this.activeEpoch === epoch;
  }

  private notify(message: string, level: "info" | "warning" | "error"): void {
    if (!this.ctx?.hasUI) return;
    try {
      this.ctx.ui.notify(message, level);
    } catch {
      // Best-effort notification.
    }
  }

  private notifyDeferred(epoch: number, message: string, level: "info" | "warning" | "error"): void {
    const timer = setImmediate(() => {
      if (!this.isSessionActive(epoch)) return;
      this.notify(message, level);
    });
    timer.unref?.();
  }

  private teardownUiBindings(): void {
    this.unmountTranscript?.();
    this.unmountTranscript = undefined;
    this.screens?.dispose();
    this.screens = undefined;
    this.slots.clear();
    this.initialScanPendingSlots.clear();
    this.streamingCount = 0;
    this.tui = undefined;
  }

  private cancelPendingConfigTimer(): void {
    if (this.pendingConfigTimer !== undefined) {
      clearImmediate(this.pendingConfigTimer);
      this.pendingConfigTimer = undefined;
    }
  }

  private cancelInflight(): void {
    this.cancelPendingConfigTimer();
    this.pendingConfigPromise = undefined;
    this.abortController.abort();
    this.abortController = new AbortController();
  }

  startSession(ctx: ExtensionContext): void {
    this.disposed = false;
    this.cancelInflight();
    this.teardownUiBindings();
    this.activeEpoch++;
    this.ctx = ctx;
    this.activeScope = undefined;
    this.checks = undefined;
    this.settings = undefined;
    this.configBrokenDetail = undefined;
    this.warnedCliOnlyRegular = false;

    const currentEpoch = this.activeEpoch;
    // Hold verification until initial config finishes loading so historical slots render once with real settings.
    this.configReady = false;
    this.configRevision++;

    if (ctx.mode === "tui") {
      this.mountWidget(ctx, currentEpoch);
    }

    // Defer config parsing and deferred chunk evaluation until right after session_start paints,
    // unless historical slots or an immediate /open command demand it sooner.
    this.pendingConfigTimer = setImmediate(() => {
      this.pendingConfigTimer = undefined;
      if (!this.isSessionActive(currentEpoch) || this.configReady) return;
      void this.ensureInitialConfig(currentEpoch);
    });
    this.pendingConfigTimer.unref?.();
  }

  private ensureInitialConfig(epoch: number): Promise<void> {
    this.cancelPendingConfigTimer();
    if (this.configReady || !this.isSessionActive(epoch)) {
      return Promise.resolve();
    }
    if (this.pendingConfigPromise && this.pendingConfigPromise.epoch === epoch) {
      return this.pendingConfigPromise.promise;
    }
    const promise = this.loadInitialConfig(epoch, this.getConfigPath());
    this.pendingConfigPromise = { epoch, promise };
    return promise;
  }

  private async loadInitialConfig(epoch: number, path: string): Promise<void> {
    const nextRevision = this.configRevision + 1;
    // Fast-path missing config file on empty startup so deferred.cjs stays unloaded
    // until a config file exists, historical slots appear, or /open is invoked.
    let missing = false;
    try {
      lstatSync(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        missing = true;
      }
    }
    if (missing) {
      if (!this.isSessionActive(epoch)) return;
      this.configReady = true;
      this.configRevision = nextRevision;
      this.settings = undefined;
      this.configBrokenDetail = undefined;
      if (this.slots.size > 0) {
        this.recomputeAllSlots(epoch);
      }
      return;
    }

    const { defaultSettings, loadConfig } = loadDeferred();
    const loaded = await loadConfig(path, this.platform, nextRevision);
    if (!this.isSessionActive(epoch)) return;

    this.configReady = true;
    if (loaded.ok) {
      this.configRevision = nextRevision;
      this.settings = loaded.value;
      this.configBrokenDetail = undefined;
    } else {
      this.configRevision = nextRevision;
      this.settings = defaultSettings(path, nextRevision, true);
      this.configBrokenDetail = loaded.detail ?? loaded.reason;
      this.notify(`file-opener config error: ${this.configBrokenDetail}`, "warning");
    }

    this.recomputeAllSlots(epoch);
  }

  private mountWidget(ctx: ExtensionContext, epoch: number): void {
    ctx.ui.setWidget(
      WIDGET_KEY,
      (tui): Component & { dispose(): void } => {
        if (!this.isSessionActive(epoch)) {
          return { render: () => [], invalidate: () => {}, dispose: () => {} };
        }
        this.attachTui(tui, epoch);
        return {
          render: () => {
            if (this.isSessionActive(epoch)) {
              this.screens?.sync();
            }
            return [];
          },
          invalidate: () => {
            if (this.isSessionActive(epoch)) {
              this.screens?.sync();
            }
          },
          dispose: () => {
            if (this.tui === tui) {
              this.teardownUiBindings();
            }
          },
        };
      },
      { placement: "belowEditor" },
    );
  }

  private attachTui(tui: TUI, epoch: number): void {
    this.teardownUiBindings();
    this.tui = tui;

    this.screens = bindScreens(
      tui,
      (plan) => {
        void this.open(plan);
      },
      () => {
        this.invalidateAllSlotsOnly();
      },
      { doubleClickDelayMs: this.doubleClickDelayMs },
    );

    this.initialScanInProgress = true;
    this.initialScanPendingSlots.clear();
    const mounted = mountTranscript(tui, this);
    this.initialScanInProgress = false;

    if (!mounted.ok) {
      if (!this.warnedMountFailure) {
        this.warnedMountFailure = true;
        this.notifyDeferred(
          epoch,
          `file-opener link decoration unavailable (${mounted.detail ?? mounted.reason}); /open remains active.`,
          "warning",
        );
      }
      return;
    }
    this.unmountTranscript = mounted.value;
    if (this.configReady) {
      void this.verifyBatch([...this.initialScanPendingSlots], epoch);
    } else if (this.initialScanPendingSlots.size > 0) {
      void this.ensureInitialConfig(epoch);
    }
    this.initialScanPendingSlots.clear();
  }

  onTreeOrCompact(ctx: ExtensionContext): void {
    if (this.disposed) return;
    this.cancelInflight();
    this.activeEpoch++;
    this.ctx = ctx;
    this.activeScope = undefined;
    this.checks = undefined;
    this.screens?.revokeAll();

    const currentEpoch = this.activeEpoch;
    if (this.configReady) {
      this.recomputeAllSlots(currentEpoch);
    } else {
      void this.ensureInitialConfig(currentEpoch);
    }
  }

  onToolExecutionEnd(toolName: string, args: unknown): void {
    if (this.disposed || !this.ctx) return;
    if (toolName !== "write" && toolName !== "edit" && toolName !== "bash" && toolName !== "powershell") {
      return;
    }
    if (!this.checks && this.slots.size === 0) {
      return;
    }

    const checks = this.ensureChecks();
    if (toolName === "bash" || toolName === "powershell") {
      // Shell commands can modify arbitrary paths (e.g. chmod +x, rm, mv), so drop all
      // positive/negative cache entries and re-verify mounted slots.
      checks.clear();
      this.recomputeAllSlots(this.activeEpoch);
      return;
    }

    const mutatedPaths: string[] = [];
    if (args && typeof args === "object") {
      const candidatePath = (args as { path?: unknown; file_path?: unknown }).path
        ?? (args as { file_path?: unknown }).file_path;
      if (typeof candidatePath === "string" && candidatePath.length > 0) {
        const resolved = loadDeferred().resolveLocal(
          { origin: "plain", raw: candidatePath, path: candidatePath },
          this.ensureScope(),
        );
        if (resolved.ok) mutatedPaths.push(resolved.value);
      }
    }

    if (mutatedPaths.length > 0) {
      checks.invalidatePaths(mutatedPaths);
    }
    checks.invalidateNegative();
    this.recomputeAllSlots(this.activeEpoch);
  }

  shutdown(): void {
    this.disposed = true;
    this.activeEpoch++;
    this.cancelInflight();
    this.checks?.clear();
    this.checks = undefined;
    this.teardownUiBindings();
    this.ctx = undefined;
  }

  // --- TranscriptPaintBridge ---

  onSlotUpdate(body: AssistantBodyUpdate): void {
    let slot = this.slots.get(body.md);
    if (!slot) {
      slot = {
        md: body.md,
        original: body.original,
        streaming: body.streaming,
        hasControlChars: body.hasControlChars,
        slotRevision: 1,
        sourceRefs: [],
        planByRefKey: undefined,
        displayHitsCache: new WeakMap(),
        boundCache: undefined,
      };
      this.slots.set(body.md, slot);
      if (body.streaming) this.streamingCount++;
    } else {
      const wasStreaming = slot.streaming;
      const textChanged = slot.original !== body.original;
      const streamEnded = wasStreaming && !body.streaming;
      if (wasStreaming !== body.streaming) {
        this.streamingCount = Math.max(0, this.streamingCount + (body.streaming ? 1 : -1));
      }
      if (!textChanged && !streamEnded && slot.hasControlChars === body.hasControlChars) {
        return;
      }
      slot.original = body.original;
      slot.streaming = body.streaming;
      slot.hasControlChars = body.hasControlChars;
      slot.slotRevision++;
      slot.boundCache = undefined;
      slot.planByRefKey = undefined;
      this.screens?.revoke(body.md);
    }

    if (slot.streaming || slot.hasControlChars) {
      slot.sourceRefs = [];
      return;
    }

    if (this.initialScanInProgress) {
      this.initialScanPendingSlots.add(slot);
      return;
    }

    if (!this.configReady) {
      return;
    }

    void this.verifyBatch([slot], this.activeEpoch);
  }

  onSlotDrop(md: Markdown): void {
    const slot = this.slots.get(md);
    if (!slot) return;
    if (slot.streaming) {
      this.streamingCount = Math.max(0, this.streamingCount - 1);
    }
    this.slots.delete(md);
    this.initialScanPendingSlots.delete(slot);
    this.screens?.revoke(md);
  }

  getDecorationLinks(md: Markdown, displayedTokens: readonly MarkdownToken[]): DecorationLinks {
    const slot = this.slots.get(md);
    if (!slot || slot.hasControlChars) return EMPTY_DECORATION;

    this.screens?.sync();
    const viewGen = this.screens?.viewGeneration ?? 0;
    const hyperlinksEnabled = getCapabilities().hyperlinks && !isNoColorEnabled();
    const cacheKey = `${this.activeEpoch}:${this.configRevision}:${viewGen}:${slot.slotRevision}:${hyperlinksEnabled ? 1 : 0}`;
    if (slot.boundCache && slot.boundCache.key === cacheKey && slot.boundCache.tokens === displayedTokens) {
      return slot.boundCache.links;
    }

    let displayedHits = slot.displayHitsCache.get(displayedTokens);
    const { collectReferences, pairSourceAndDisplay } = loadDeferred();
    if (!displayedHits) {
      displayedHits = collectReferences(displayedTokens, this.platform);
      slot.displayHitsCache.set(displayedTokens, displayedHits);
    }

    const auto = new WeakMap<MarkdownToken, readonly LeafRange[]>();
    const local = new Map<string, string | undefined>();

    // While streaming or awaiting initial verification, keep local links non-clickable (`""`)
    // so Pi's permissive host `resolveLinkUrl` never briefly leaks unverified paths or executables.
    if (slot.streaming || !slot.planByRefKey) {
      for (const hit of displayedHits) {
        if (hit.ref.origin === "link") {
          local.set(hit.ref.raw, "");
        }
      }
      const links: DecorationLinks = { auto, local };
      slot.boundCache = { key: cacheKey, tokens: displayedTokens, links };
      return links;
    }

    const pairedHits = pairSourceAndDisplay(slot.sourceRefs, displayedHits);
    const leafMap = new Map<MarkdownToken, LeafRange[]>();
    const mode = this.screens?.mode ?? "regular";
    const localConflict = new Set<string>();

    for (const hit of pairedHits) {
      const key = refKey(hit.ref);
      const result = slot.planByRefKey.get(key);
      if (!result || !result.ok) {
        if (hit.ref.origin === "link") {
          // Invalid/missing/unsafe/editorRequired local href -> `undefined` so Pi renders plain unlinked text.
          local.set(hit.ref.raw, undefined);
        }
        continue;
      }

      const plan = result.value;
      let targetUrl: string | undefined;
      if (hyperlinksEnabled) {
        if (mode === "fullscreen") {
          targetUrl = this.screens?.issue(md, plan);
        } else {
          targetUrl = plan.regularUrl;
          if (!targetUrl && plan.action.kind === "exec" && !this.warnedCliOnlyRegular) {
            this.warnedCliOnlyRegular = true;
            this.notifyDeferred(
              this.activeEpoch,
              `Editor "${plan.match.id}" is CLI-only in regular terminal mode; use /open or fullscreen clicks.`,
              "info",
            );
          }
        }
      }

      if (hit.ref.origin === "link") {
        // Valid local link without clickable URL (CLI-only regular, NO_COLOR, or hyperlinks off)
        // resolves to `""` to preserve link formatting without emitting a clickable OSC 8 target.
        const resolvedForLink = targetUrl ?? "";
        if (local.has(hit.ref.raw) && local.get(hit.ref.raw) !== resolvedForLink) {
          localConflict.add(hit.ref.raw);
        } else {
          local.set(hit.ref.raw, resolvedForLink);
        }
        continue;
      }

      if (targetUrl) {
        let list = leafMap.get(hit.leaf);
        if (!list) {
          list = [];
          leafMap.set(hit.leaf, list);
        }
        list.push({ start: hit.start, end: hit.end, url: targetUrl });
      }
    }

    for (const conflictedHref of localConflict) {
      local.set(conflictedHref, undefined);
    }

    for (const [leaf, ranges] of leafMap) {
      auto.set(leaf, ranges);
    }

    const links: DecorationLinks = { auto, local };
    slot.boundCache = { key: cacheKey, tokens: displayedTokens, links };
    return links;
  }

  private invalidateAllSlotsOnly(): void {
    let touched = false;
    for (const slot of this.slots.values()) {
      slot.boundCache = undefined;
      try {
        slot.md.invalidate();
        touched = true;
      } catch {
        // Best-effort.
      }
    }
    if (touched) {
      this.tui?.requestRender();
    }
  }

  private recomputeAllSlots(epoch: number): void {
    const readySlots: SlotState[] = [];
    for (const slot of this.slots.values()) {
      slot.slotRevision++;
      slot.boundCache = undefined;
      slot.planByRefKey = undefined;
      this.screens?.revoke(slot.md);
      if (!slot.streaming && !slot.hasControlChars) {
        readySlots.push(slot);
      }
    }
    if (readySlots.length > 0) {
      void this.verifyBatch(readySlots, epoch);
    } else {
      this.invalidateAllSlotsOnly();
    }
  }

  private async verifyBatch(batch: readonly SlotState[], epoch: number): Promise<void> {
    if (batch.length === 0 || !this.isSessionActive(epoch)) return;
    const { collectReferences, createOpenPlan, resolveLocal } = loadDeferred();
    const scope = this.ensureScope();
    const checks = this.ensureChecks();
    const settings = this.ensureSettings();
    const configRev = this.configRevision;
    const signal = this.abortController.signal;

    const snapshots = batch.map((slot) => ({
      slot,
      slotRevision: slot.slotRevision,
      original: slot.original,
    }));

    const preparedSlots: Array<{
      readonly slot: SlotState;
      readonly slotRevision: number;
      readonly sourceRefs: readonly Reference[];
      readonly plans: Map<string, Result<OpenPlan>>;
    }> = [];

    for (const snap of snapshots) {
      if (!this.isSessionActive(epoch) || this.configRevision !== configRev || signal.aborted) return;
      if (snap.slot.slotRevision !== snap.slotRevision || snap.slot.streaming) continue;

      const tokens = lexBody(snap.original);
      const sourceRefs = collectReferences(tokens, this.platform).map((h) => h.ref);
      const plans = new Map<string, Result<OpenPlan>>();

      if (this.configBrokenDetail) {
        for (const ref of sourceRefs) {
          plans.set(refKey(ref), err("config", this.configBrokenDetail));
        }
        preparedSlots.push({ slot: snap.slot, slotRevision: snap.slotRevision, sourceRefs, plans });
        continue;
      }

      const uniquePaths = new Set<string>();
      const refEntries: Array<{ readonly key: string; readonly ref: Reference; readonly abs?: string; readonly preErr?: Result<OpenPlan> }> = [];
      for (const ref of sourceRefs) {
        const key = refKey(ref);
        if (plans.has(key)) continue;
        const resolved = resolveLocal(ref, scope);
        if (!resolved.ok) {
          plans.set(key, resolved);
          continue;
        }
        if (!uniquePaths.has(resolved.value)) {
          if (uniquePaths.size >= MAX_UNIQUE_PATHS_PER_SLOT) continue;
          uniquePaths.add(resolved.value);
        }
        refEntries.push({ key, ref, abs: resolved.value });
      }

      const inspectedByPath = new Map<string, Result<import("./model.js").FileInfo>>();
      await Promise.all(
        [...uniquePaths].map(async (abs) => {
          const res = await checks.lookup(abs, signal);
          inspectedByPath.set(abs, res);
        }),
      );

      if (!this.isSessionActive(epoch) || this.configRevision !== configRev || signal.aborted) return;

      for (const entry of refEntries) {
        const info = entry.abs ? inspectedByPath.get(entry.abs) : undefined;
        if (!info) continue;
        if (!info.ok) {
          plans.set(entry.key, info);
          continue;
        }
        plans.set(entry.key, createOpenPlan(entry.ref, info.value, settings, this.platform));
      }

      preparedSlots.push({ slot: snap.slot, slotRevision: snap.slotRevision, sourceRefs, plans });
    }

    if (!this.isSessionActive(epoch) || this.configRevision !== configRev || signal.aborted) return;

    // Commit all completed slots in ONE coalesced render pass to prevent repeated TuiMainScreen fullRender clears.
    let invalidatedAny = false;
    for (const ready of preparedSlots) {
      if (this.slots.get(ready.slot.md) !== ready.slot || ready.slot.slotRevision !== ready.slotRevision || ready.slot.streaming) {
        continue;
      }
      ready.slot.sourceRefs = ready.sourceRefs;
      ready.slot.planByRefKey = ready.plans;
      ready.slot.boundCache = undefined;
      try {
        ready.slot.md.invalidate();
        invalidatedAny = true;
      } catch {
        // Best-effort invalidation.
      }
    }

    if (invalidatedAny) {
      this.tui?.requestRender();
    }
  }

  // --- PickerSessionBridge ---

  configStatusSummary(): string {
    const settings = this.ensureSettings();
    const mode = this.screens?.mode ?? "regular";
    const status = this.configBrokenDetail
      ? `error (${this.configBrokenDetail})`
      : settings.present
        ? "loaded"
        : "default (no config file)";
    return `file-opener | config=${settings.configPath} (${status}) | defaultEditor=${settings.defaultEditor} | associations=${settings.associations.size} | mode=${mode}`;
  }

  async reloadConfig(): Promise<Result<string>> {
    const epoch = this.activeEpoch;
    const path = this.getConfigPath();
    const nextRevision = this.configRevision + 1;
    const loaded = await loadDeferred().loadConfig(path, this.platform, nextRevision);
    if (!this.isSessionActive(epoch)) {
      return err("stale", "Session changed during reload");
    }
    if (!loaded.ok) {
      // Preserve last valid snapshot on reload failure.
      return loaded;
    }

    this.configReady = true;
    this.configRevision = nextRevision;
    this.settings = loaded.value;
    this.configBrokenDetail = undefined;
    this.checks?.clear();
    this.screens?.revokeAll();
    this.recomputeAllSlots(epoch);
    return ok(this.configStatusSummary());
  }

  async prepareFresh(refs: readonly Reference[]): Promise<readonly Result<OpenPlan>[]> {
    const { createOpenPlan, resolveLocal } = loadDeferred();
    if (!this.configReady) {
      const epoch = this.activeEpoch;
      await this.ensureInitialConfig(epoch);
      if (!this.isSessionActive(epoch)) return refs.map(() => err("stale", "Session changed"));
    }
    if (this.configBrokenDetail) {
      return refs.map(() => err("config", this.configBrokenDetail));
    }
    const scope = this.ensureScope();
    const settings = this.ensureSettings();
    const inspectFn = this.getInspectFn();
    const signal = this.abortController.signal;
    const resolvedByIdx = refs.map((ref) => resolveLocal(ref, scope));
    const uniqueAbs = new Set<string>();
    for (const r of resolvedByIdx) {
      if (r.ok) uniqueAbs.add(r.value);
    }

    // Bypass cache for `/open` so deleted/changed files are never listed.
    const inspected = new Map<string, Result<import("./model.js").FileInfo>>();
    const list = [...uniqueAbs];
    const batchSize = 4;
    for (let i = 0; i < list.length; i += batchSize) {
      const chunk = list.slice(i, i + batchSize);
      await Promise.all(
        chunk.map(async (abs) => {
          inspected.set(abs, await inspectFn(abs, scope, signal));
        }),
      );
    }

    return refs.map((ref, idx) => {
      const resolved = resolvedByIdx[idx]!;
      if (!resolved.ok) return resolved;
      const info = inspected.get(resolved.value);
      if (!info) return err("missing", "File does not exist");
      if (!info.ok) return info;
      return createOpenPlan(ref, info.value, settings, this.platform);
    });
  }

  async open(plan: OpenPlan): Promise<void> {
    const epoch = this.activeEpoch;
    const outcome = await loadDeferred().activatePlan(plan, {
      scope: this.ensureScope(),
      settings: this.ensureSettings(),
      signal: this.abortController.signal,
      current: () => this.isSessionActive(epoch),
      run: this.runFn,
      inspect: this.getInspectFn(),
    });
    if (!outcome.ok && this.isSessionActive(epoch)) {
      this.notify(`Cannot open file: ${formatActivationError(outcome)}`, "warning");
    }
  }

  async handleOpenCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
    if (!this.configReady && this.ctx) {
      await this.ensureInitialConfig(this.activeEpoch);
    }
    await loadDeferred().runOpenCommand(args, ctx, this);
  }
}
