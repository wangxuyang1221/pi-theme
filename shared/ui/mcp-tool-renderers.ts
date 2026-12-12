import { isDeepStrictEqual } from "node:util";
import {
  highlightCode,
  sessionEntryToContextMessages,
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { getCapabilities } from "@earendil-works/pi-tui";
import { record } from "./codemode-data.js";
import { wrapExpandedLines } from "./explore-output.js";
import { hostKeybindingHints, type HostKeybindingHints } from "./keybinding-hints.js";
import {
  fitToWidth,
  wrapTextWithAnsiFast,
  normalizeOutputPad,
  normalizeWidth,
  padOutputLines,
  resolveOutputPad,
} from "./layout.js";
import {
  classifyRemoteFailureStatus,
  createToolPaint,
  formatRemoteStatusWord,
  isRemoteTool,
  loadedToolSummary,
  parseRemoteIdentity,
  prepareRemotePreview,
  type PreviewStatus,
  type PreviewSurface,
  type ToolPresentationSkin,
  type ToolPreview,
} from "./mcp-tool-preview.js";
import type { RenderCacheScope, ToolRenderCache } from "./render-cache.js";
import { ResponsiveLinesComponent } from "./responsive-lines.js";
import { getToolThemeFingerprint } from "./theme-fingerprint.js";
import { previewVisualLines } from "./tool-preview-lines.js";

const COLLAPSED_PREVIEW_LINES = 5;
const EXPANDED_DIRECT_VISUAL_LINES = 500;
const EXPANDED_NESTED_VISUAL_LINES = 8;
const MAX_HIGHLIGHT_LINE_CHARS = 4096;

export interface RenderRemoteBodyOptions {
  readonly preview: ToolPreview;
  readonly highlightJson?: (lines: readonly string[]) => readonly string[];
  readonly skin: ToolPresentationSkin;
  readonly theme: Theme;
  readonly width: number;
  readonly expanded: boolean;
  readonly isPartial: boolean;
  readonly showImages: boolean;
  readonly expandKeys: string;
  readonly surface: PreviewSurface;
  /** Prefix failure/timeout lines with the status word when renderCall rendered a neutral title. */
  readonly includeStatusPrefix?: boolean;
}

/**
 * Pure body renderer shared by top-level MCP/resource/tool_search cards and
 * nested codemode children (no stateful component mounting or side effects).
 */
export function renderRemotePreviewBody(options: RenderRemoteBodyOptions): string[] {
  const { preview, skin, theme, expanded, isPartial, showImages, expandKeys, surface } = options;
  const safeWidth = normalizeWidth(options.width);
  if (safeWidth === 0) return [];

  const paint = createToolPaint(theme);
  const useIndentedDiscovery = Boolean(
    skin.discoveryIndentsResult
    && preview.kind !== "mcp-call"
    && !options.includeStatusPrefix,
  );
  const elbow = useIndentedDiscovery
    ? skin.connector("continuation", 0, paint, surface, safeWidth)
    : skin.connector("first", 0, paint, surface, safeWidth);
  const cont = skin.connector("continuation", 0, paint, surface, safeWidth);
  const contWidth = cont.length;
  const contentWidth = Math.max(1, safeWidth - contWidth);
  const maxExpandedVisual = surface === "transcript" ? EXPANDED_DIRECT_VISUAL_LINES : EXPANDED_NESTED_VISUAL_LINES;
  const caps = getCapabilities();
  const inlineImagesActive = Boolean(surface === "transcript" && caps.images && showImages);

  const out: string[] = [];
  let usedFirst = false;
  const pushLine = (styled: string) => {
    const lead = !usedFirst ? elbow : cont;
    usedFirst = true;
    out.push(fitToWidth(`${paint.fg("dim", lead)}${styled}`, safeWidth, { ellipsis: "…" }));
  };

  if (isPartial) {
    const msg = preview.progress || "Running…";
    pushLine(paint.fg("muted", msg));
    return out;
  }

  const hostTruncated = Boolean(
    preview.fullOutputPath || preview.notices.some((notice) => notice.startsWith("Truncated capture")),
  );
  const limitedReason = hostTruncated ? "host output truncated" : "UI display limit; full text in session";

  if (preview.status === "failed" || preview.status === "interrupted" || preview.status === "timed_out" || preview.status === "cancelled") {
    const color = preview.status === "failed" ? "error" : "warning";
    const statusWord = formatRemoteStatusWord(preview.status);
    const errText = preview.bodyText.trim();
    const errLines = errText ? errText.split("\n") : [statusWord];
    const formatFirstErr = (raw: string): string => {
      const trimmed = raw.trim() || statusWord;
      if (!options.includeStatusPrefix) return trimmed;
      return trimmed.toLowerCase().startsWith(statusWord.toLowerCase()) ? trimmed : `${statusWord} · ${trimmed}`;
    };
    if (!expanded) {
      pushLine(paint.fg(color, formatFirstErr(errLines[0]!)));
      if (preview.availability === "limited") {
        pushLine(paint.fg("dim", `… Preview truncated (${limitedReason})`));
      }
    } else {
      const prefixed = [formatFirstErr(errLines[0]!), ...errLines.slice(1)];
      const wrapped = wrapExpandedLines(prefixed, contentWidth, (segment) => segment);
      for (const seg of wrapped.slice(0, maxExpandedVisual)) {
        pushLine(paint.fg(color, seg));
      }
      if (wrapped.length > maxExpandedVisual) {
        const hidden = wrapped.length - maxExpandedVisual;
        const note = preview.availability === "limited"
          ? `… +${hidden}+ more lines (${limitedReason})`
          : `… +${hidden} more lines`;
        pushLine(paint.fg("dim", note));
      } else if (preview.availability === "limited") {
        pushLine(paint.fg("dim", `… Preview truncated (${limitedReason})`));
      }
    }
    for (const notice of preview.notices) {
      for (const seg of wrapTextWithAnsiFast(notice, contentWidth)) {
        pushLine(paint.fg("warning", seg));
      }
    }
    if (preview.fullOutputPath) {
      pushLine(paint.fg("warning", `Truncated capture · ${preview.fullOutputPath}`));
    }
    return out;
  }

  if (preview.availability === "missing") {
    pushLine(paint.fg("dim", "Raw result unavailable; history or cache limit"));
    return out;
  }

  // Structured discovery summaries (tool_search / list_mcp_resources / list_mcp_resource_templates)
  if (preview.summary) {
    const hint = !expanded && preview.items.length > 0 && expandKeys
      ? paint.fg("dim", ` (${expandKeys} to expand)`)
      : "";
    pushLine(`${paint.fg("muted", preview.summary)}${hint}`);
    if (expanded) {
      let emitted = 0;
      for (const item of preview.items) {
        for (const seg of wrapTextWithAnsiFast(item, contentWidth)) {
          if (emitted >= maxExpandedVisual) break;
          pushLine(paint.fg("toolOutput", seg));
          emitted++;
        }
        if (emitted >= maxExpandedVisual) break;
      }
      if (preview.items.length > emitted) {
        pushLine(paint.fg("dim", `… +${preview.items.length - emitted} more items`));
      }
    }
  } else if (!preview.bodyText.trim()) {
    if (preview.media.length > 0) {
      if (inlineImagesActive) {
        const mimeList = preview.media.map((m) => m.mimeType).join(", ");
        pushLine(paint.fg("dim", `${preview.media.length === 1 ? "Image loaded" : `${preview.media.length} images loaded`} (${mimeList})`));
      } else {
        for (const media of preview.media) {
          pushLine(paint.fg("dim", media.fallbackText));
        }
      }
    } else {
      pushLine(paint.fg("dim", "(no output)"));
    }
  } else if (!expanded) {
    const collapsedLimit = surface === "transcript" ? COLLAPSED_PREVIEW_LINES : 3;
    const prev = previewVisualLines(preview.bodyText, contentWidth, collapsedLimit);
    for (const line of prev.lines) {
      pushLine(paint.fg("toolOutput", line));
    }
    if (prev.hiddenRows > 0 || prev.scanLimited) {
      const more = prev.scanLimited
        ? "… More output"
        : `… +${prev.hiddenRows} more ${prev.hiddenRows === 1 ? "line" : "lines"}`;
      pushLine(paint.fg("dim", `${more}${expandKeys ? ` (${expandKeys} to expand)` : ""}`));
    } else if (preview.availability === "limited") {
      pushLine(paint.fg("dim", `… Preview truncated (${limitedReason})`));
    }
    if (preview.media.length > 0) {
      if (inlineImagesActive) {
        pushLine(paint.fg("dim", `[+${preview.media.length} ${preview.media.length === 1 ? "image" : "images"}]`));
      } else {
        for (const media of preview.media) {
          pushLine(paint.fg("dim", media.fallbackText));
        }
      }
    }
  } else {
    // Expanded output
    if (surface === "transcript" && preview.kind === "mcp-call" && preview.argumentLines.length > 0) {
      pushLine(paint.fg("muted", "Arguments"));
      for (const argLine of preview.argumentLines) {
        for (const seg of wrapTextWithAnsiFast(argLine, Math.max(1, contentWidth - 2))) {
          pushLine(paint.fg("dim", `  ${seg}`));
        }
      }
      pushLine(paint.fg("muted", "Output"));
    }

    let emitted = 0;
    let totalVisual = 0;
    if (preview.prettyJsonLines && preview.prettyJsonLines.length > 0) {
      const canHighlight = !paint.noColor
        && preview.prettyJsonLines.length <= 400
        && preview.prettyJsonLines.every((l) => l.length <= MAX_HIGHLIGHT_LINE_CHARS);
      let styledLines: readonly string[] = preview.prettyJsonLines;
      if (canHighlight) {
        try {
          styledLines = options.highlightJson?.(preview.prettyJsonLines)
            ?? highlightCode(preview.prettyJsonLines.join("\n"), "json");
        } catch {
          styledLines = preview.prettyJsonLines;
        }
      }
      for (const line of styledLines) {
        const wrapped = wrapTextWithAnsiFast(line, contentWidth);
        const chunks = wrapped.length > 0 ? wrapped : [""];
        for (const seg of chunks) {
          totalVisual++;
          if (emitted < maxExpandedVisual) {
            pushLine(canHighlight ? seg : paint.fg("toolOutput", seg));
            emitted++;
          }
        }
      }
    } else {
      const logical = preview.bodyText.split("\n");
      for (const line of logical) {
        const wrapped = wrapTextWithAnsiFast(line, contentWidth);
        const chunks = wrapped.length > 0 ? wrapped : [""];
        for (const seg of chunks) {
          totalVisual++;
          if (emitted < maxExpandedVisual) {
            pushLine(paint.fg("toolOutput", seg));
            emitted++;
          }
        }
      }
    }

    if (totalVisual > emitted) {
      pushLine(paint.fg("dim", `… +${totalVisual - emitted} more lines (${limitedReason})`));
    } else if (preview.availability === "limited") {
      pushLine(paint.fg("dim", `… Preview truncated (${limitedReason})`));
    }

    if (preview.media.length > 0 && !inlineImagesActive) {
      for (const media of preview.media) {
        pushLine(paint.fg("dim", media.fallbackText));
      }
    }
  }

  for (const notice of preview.notices) {
    for (const seg of wrapTextWithAnsiFast(notice, contentWidth)) {
      pushLine(paint.fg("warning", seg));
    }
  }
  if (preview.fullOutputPath) {
    pushLine(paint.fg("warning", `Truncated capture · ${preview.fullOutputPath}`));
  }

  return out;
}

export interface RemoteToolRendererServices {
  readonly getKeybindings?: () => Pick<KeybindingsManager, "getKeys"> | undefined;
  readonly renderCache?: ToolRenderCache;
  readonly readContextMessages?: (event: unknown, ctx: ExtensionContext) => Iterable<unknown>;
}

interface RemoteRowState {
  cache?: RenderCacheScope;
  preview?: ToolPreview;
  revision: number;
  callComponent?: ResponsiveLinesComponent;
  resultComponent?: ResponsiveLinesComponent;
  standaloneCall?: boolean;
}

interface SettledRemoteOutcome {
  readonly status: PreviewStatus;
  readonly durationMs?: number;
  readonly identity: ReturnType<typeof parseRemoteIdentity>;
  readonly summary?: string;
}

const MAX_SETTLED_REMOTE_CALLS = 512;

/**
 * Register display-only `renderShell: "self"` renderers for Pi 1.8.0's MCP tools,
 * MCP resource tools, and `tool_search`. Never registers or wraps tool execution.
 */
export function registerRemoteToolRenderers(
  pi: ExtensionAPI,
  skin: ToolPresentationSkin,
  services: RemoteToolRendererServices = {},
): void {
  if (typeof pi.registerToolRenderer !== "function") return;
  const activeCalls = new Set<string>();
  const settledCalls = new Map<string, SettledRemoteOutcome>();
  const recordSettled = (id: string, tool: string, status: PreviewStatus, details: unknown, durationMs?: number) => {
    if (!id) return;
    if (settledCalls.size >= MAX_SETTLED_REMOTE_CALLS && !settledCalls.has(id)) {
      const oldest = settledCalls.keys().next().value;
      if (oldest !== undefined) settledCalls.delete(oldest);
    }
    // Export can serialize the heading before renderResult. Preserve only the
    // display fields needed there, never arbitrary host/provider metadata.
    settledCalls.set(id, {
      status, durationMs, identity: parseRemoteIdentity(tool, details),
      summary: tool === "tool_search" && status === "completed" ? loadedToolSummary(details) : undefined,
    });
  };

  if (typeof pi.on === "function") {
    const rebuildFromSession = (event: unknown, ctx: ExtensionContext) => {
      if (ctx.mode !== "tui") return;
      activeCalls.clear();
      settledCalls.clear();
      const ingest = (msg: unknown) => {
        const item = record(msg);
        if (item?.role === "toolResult" && typeof item.toolCallId === "string" && typeof item.toolName === "string" && isRemoteTool(item.toolName)) {
          const content = Array.isArray(item.content) ? item.content as readonly { type: string; text?: string }[] : undefined;
          recordSettled(item.toolCallId, item.toolName,
            classifyRemoteFailureStatus(content, item.details, item.isError === true),
            item.details, typeof item.durationMs === "number" ? item.durationMs : undefined);
        }
      };
      if (services.readContextMessages) {
        for (const msg of services.readContextMessages(event, ctx)) ingest(msg);
        return;
      }
      if (!ctx.sessionManager || typeof ctx.sessionManager.buildContextEntries !== "function") return;
      for (const entry of ctx.sessionManager.buildContextEntries()) {
        for (const msg of sessionEntryToContextMessages(entry)) ingest(msg);
      }
    };
    pi.on("session_start", rebuildFromSession);
    pi.on("session_tree", rebuildFromSession);
    pi.on("session_compact", rebuildFromSession);
    pi.on("session_shutdown", () => {
      activeCalls.clear();
      settledCalls.clear();
    });
    pi.on("tool_execution_start", (event, ctx) => {
      if (ctx.mode !== "tui" || !isRemoteTool(event.toolName)) return;
      activeCalls.add(event.toolCallId);
      settledCalls.delete(event.toolCallId);
    });
    pi.on("tool_execution_end", (event, ctx) => {
      if (ctx.mode !== "tui" || !isRemoteTool(event.toolName)) return;
      activeCalls.delete(event.toolCallId);
      const res = record(event.result);
      const content = Array.isArray(res?.content) ? res.content as readonly { type: string; text?: string }[] : undefined;
      recordSettled(event.toolCallId, event.toolName,
        classifyRemoteFailureStatus(content, res?.details, event.isError === true), res?.details, event.durationMs);
    });
  }

  pi.registerToolRenderer((toolName, next): ToolRenderers | undefined => {
    if (!isRemoteTool(toolName)) return next();

    return {
      renderShell: "self",
      renderCall(args, theme, context) {
        const state = context.state as RemoteRowState;
        const comp = (context.lastComponent instanceof ResponsiveLinesComponent
          ? context.lastComponent
          : state.callComponent) ?? new ResponsiveLinesComponent();
        state.callComponent = comp;
        state.revision ??= 0;
        const outputPad = normalizeOutputPad(context.outputPad);
        const rawArgs = record(args) ?? {};
        const settled = context.toolCallId ? settledCalls.get(context.toolCallId) : undefined;
        // Cold HTML export invokes renderCall with isPartial=true, executionStarted=true,
        // argsComplete=true and serializes immediately before renderResult runs. Render a
        // status-neutral call heading instead of freezing "Calling" / "Running" into HTML.
        const standaloneCall = Boolean(
          context.isPartial !== false
          && context.executionStarted
          && context.argsComplete
          && !settled
          && !activeCalls.has(context.toolCallId),
        );
        if (standaloneCall) {
          state.standaloneCall = true;
        } else if (context.isPartial === false || settled) {
          state.standaloneCall = false;
        }
        const fallback = state.preview ?? prepareRemotePreview({
          toolName,
          args: rawArgs,
          isPartial: settled ? false : (context.isPartial ?? true),
          isError: Boolean(context.isError),
          executionStarted: Boolean(context.executionStarted),
          durationMs: settled ? settled.durationMs : context.durationMs,
          showImages: context.showImages,
          statusOverride: settled?.status,
        });
        comp.setRenderer((width) => {
          const safeWidth = normalizeWidth(width);
          if (safeWidth === 0) return [];
          const pad = resolveOutputPad(safeWidth, outputPad);
          const inner = safeWidth - pad * 2;
          const paint = createToolPaint(theme);
          const current = state.preview ?? { ...fallback, ...settled?.identity, summary: settled?.summary };
          const heading = skin.heading(current, paint, inner, "transcript", !state.preview && standaloneCall);
          return padOutputLines(heading, safeWidth, pad);
        }, { linesAlreadyFit: true });
        return comp;
      },

      renderResult(result, opts, theme, context) {
        const state = context.state as RemoteRowState;
        const comp = (context.lastComponent instanceof ResponsiveLinesComponent
          ? context.lastComponent
          : state.resultComponent) ?? new ResponsiveLinesComponent();
        state.resultComponent = comp;

        const preview = prepareRemotePreview({
          toolName,
          args: context.args,
          result: result as { content?: readonly { type: string; text?: string; data?: string; mimeType?: string }[]; details?: unknown },
          isPartial: opts.isPartial,
          isError: Boolean(context.isError),
          executionStarted: true,
          durationMs: opts.isPartial ? undefined : context.durationMs,
          showImages: context.showImages,
        });

        // Compare bounded, redacted display data. Raw JSON must never be a cache key,
        // and providers can mutate any block of the same result array in place.
        if (!isDeepStrictEqual(state.preview, preview)) {
          state.preview = preview;
          state.revision = (state.revision ?? 0) + 1;
          state.callComponent?.invalidate();
        }

        const outputPad = normalizeOutputPad(context.outputPad);
        const expandKeys = hostKeybindingHints(
          context as Partial<HostKeybindingHints>,
          services.getKeybindings?.(),
        ).keyText("app.tools.expand");
        const showImages = Boolean(context.showImages);
        const scope = state.cache ??= services.renderCache?.scope();
        const revision = state.revision;
        const includesSyntax = Boolean(opts.expanded && preview.prettyJsonLines?.length);
        const themeFp = getToolThemeFingerprint(theme, {
          syntax: includesSyntax,
          extra: skin.themeFingerprint(theme, includesSyntax),
        });

        const includeStatusPrefix = Boolean(state.standaloneCall);
        comp.setRenderer((width) => {
          const safeWidth = normalizeWidth(width);
          if (safeWidth === 0) return [];
          const pad = resolveOutputPad(safeWidth, outputPad);
          const inner = safeWidth - pad * 2;
          const compute = () => padOutputLines(
            renderRemotePreviewBody({
              preview,
              skin,
              theme,
              width: inner,
              expanded: opts.expanded,
              isPartial: opts.isPartial,
              showImages,
              expandKeys,
              surface: "transcript",
              includeStatusPrefix,
              highlightJson(lines) {
                const highlight = () => highlightCode(lines.join("\n"), "json");
                if (!scope) return highlight();
                const slot = `remote-json\0${scope.identity(state)}`;
                const key = [slot, revision, themeFp].join("\0");
                return scope.linesForRevision?.(slot, revision, key, highlight) ?? scope.lines(key, highlight);
              },
            }),
            safeWidth,
            pad,
          );
          if (!scope) return compute();
          const stateId = scope.identity(state);
          const layoutKey = [
            "remote-result",
            skin.cacheId,
            stateId,
            revision,
            preview.status,
            safeWidth,
            pad,
            opts.expanded ? "1" : "0",
            opts.isPartial ? "1" : "0",
            showImages ? "1" : "0",
            includeStatusPrefix ? "1" : "0",
            expandKeys,
            themeFp,
          ].join("\0");
          return scope.linesForRevision
            ? scope.linesForRevision(`remote\0${stateId}`, revision, layoutKey, compute)
            : scope.lines(layoutKey, compute);
        }, { linesAlreadyFit: true });
        return comp;
      },
    };
  });
}
