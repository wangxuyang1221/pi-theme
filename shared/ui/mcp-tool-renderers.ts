import {
  highlightCode,
  sessionEntryToContextMessages,
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { getCapabilities, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { record } from "./codemode-data.js";
import { getImmutableThemeToken, isHighlightGrammarFull } from "./codemode-presentation.js";
import { wrapExpandedLines } from "./explore-output.js";
import { bindingText, type HostKeybindingHints } from "./keybinding-hints.js";
import {
  fitToWidth,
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
  prepareRemotePreview,
  type PreviewStatus,
  type PreviewSurface,
  type ToolPresentationSkin,
  type ToolPreview,
} from "./mcp-tool-preview.js";
import type { ToolRenderCache } from "./render-cache.js";
import { ResponsiveLinesComponent } from "./responsive-lines.js";
import { getEditSyntaxFingerprint } from "./syntax-palette.js";
import { getToolThemeFingerprint } from "./theme-fingerprint.js";
import { isNoColor, previewVisualLines } from "./tool-preview-lines.js";

const COLLAPSED_PREVIEW_LINES = 5;
const EXPANDED_DIRECT_VISUAL_LINES = 500;
const EXPANDED_NESTED_VISUAL_LINES = 8;
const MAX_HIGHLIGHT_LINE_CHARS = 4096;

const remoteThemeIntern = new Map<string, string>();
let nextRemoteThemeId = 1;
const remoteThemeCache = new WeakMap<object, Map<string, string>>();
const remoteSyntaxCache = new WeakMap<object, Map<string, string>>();

function internRemoteKey(full: string): string {
  let id = remoteThemeIntern.get(full);
  if (id === undefined) {
    id = `r${nextRemoteThemeId++}`;
    remoteThemeIntern.set(full, id);
  }
  return id;
}

function getRemoteThemeKey(theme: Theme, skin: ToolPresentationSkin, includesSyntax: boolean): string {
  const token = getImmutableThemeToken(theme);
  if (!token) {
    return getToolThemeFingerprint(theme, {
      syntax: includesSyntax,
      extra: skin.themeFingerprint(theme, includesSyntax),
    });
  }
  const noColor = isNoColor() ? "1" : "0";
  const appearance = theme.appearance ?? "";
  const boldSample = theme.bold("x");
  const grammar = includesSyntax ? (isHighlightGrammarFull(theme) ? "1" : "0") : "0";
  const slot = `${skin.cacheId}\0${includesSyntax ? "1" : "0"}\0${noColor}\0${appearance}\0${boldSample}\0${grammar}`;
  let bySlot = remoteThemeCache.get(token);
  let id = bySlot?.get(slot);
  if (id === undefined) {
    id = internRemoteKey(
      getToolThemeFingerprint(theme, {
        syntax: includesSyntax,
        extra: skin.themeFingerprint(theme, includesSyntax),
      }),
    );
    if (!bySlot) {
      bySlot = new Map();
      remoteThemeCache.set(token, bySlot);
    }
    bySlot.set(slot, id);
  }
  return id;
}

function getRemoteSyntaxKey(theme: Theme): string {
  const token = getImmutableThemeToken(theme);
  if (!token) return getEditSyntaxFingerprint(theme);
  const grammar = isHighlightGrammarFull(theme) ? "1" : "0";
  let bySlot = remoteSyntaxCache.get(token);
  let id = bySlot?.get(grammar);
  if (id === undefined) {
    id = internRemoteKey(getEditSyntaxFingerprint(theme));
    if (!bySlot) {
      bySlot = new Map();
      remoteSyntaxCache.set(token, bySlot);
    }
    bySlot.set(grammar, id);
  }
  return id;
}

function fitsSingleLineAscii(line: string, width: number): boolean {
  let visible = 0;
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      if (++visible > width) return false;
      continue;
    }
    if (code === 0x1b && i + 1 < line.length && line.charCodeAt(i + 1) === 0x5b) {
      let j = i + 2;
      while (j < line.length) {
        const c = line.charCodeAt(j);
        if (c >= 0x20 && c <= 0x3f) { j++; continue; }
        if (c === 0x6d) break;
        return false;
      }
      if (j >= line.length) return false;
      i = j;
      continue;
    }
    return false;
  }
  return true;
}

function wrapLineFast(line: string, width: number): string[] {
  if (line.length === 0) return [""];
  if (fitsSingleLineAscii(line, width)) return [line];
  return wrapTextWithAnsi(line, width);
}

export interface RenderRemoteBodyOptions {
  readonly preview: ToolPreview;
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
  /** Optional width-independent memoized JSON highlighter backed by ToolRenderCache. */
  readonly getHighlightedJson?: (lines: readonly string[]) => readonly string[];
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
  const styledElbow = paint.fg("dim", elbow);
  const styledCont = paint.fg("dim", cont);
  let usedFirst = false;
  const pushLine = (styled: string) => {
    const lead = !usedFirst ? styledElbow : styledCont;
    usedFirst = true;
    out.push(fitToWidth(`${lead}${styled}`, safeWidth, { ellipsis: "…" }));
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
      for (const seg of wrapLineFast(notice, contentWidth)) {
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
        for (const seg of wrapLineFast(item, contentWidth)) {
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
      const argWidth = Math.max(1, contentWidth - 2);
      for (const argLine of preview.argumentLines) {
        for (const seg of wrapLineFast(argLine, argWidth)) {
          pushLine(paint.fg("dim", `  ${seg}`));
        }
      }
      pushLine(paint.fg("muted", "Output"));
    }

    let emitted = 0;
    let totalVisual = 0;
    const prettyJsonLines = preview.prettyJsonLines;
    if (prettyJsonLines && prettyJsonLines.length > 0) {
      const canHighlight = !paint.noColor
        && prettyJsonLines.length <= 400
        && prettyJsonLines.every((l) => l.length <= MAX_HIGHLIGHT_LINE_CHARS);
      let styledLines: readonly string[] = prettyJsonLines;
      if (canHighlight) {
        try {
          styledLines = options.getHighlightedJson
            ? options.getHighlightedJson(prettyJsonLines)
            : highlightCode(prettyJsonLines.join("\n"), "json");
        } catch {
          styledLines = prettyJsonLines;
        }
      }
      for (const line of styledLines) {
        const wrapped = wrapLineFast(line, contentWidth);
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
        const wrapped = wrapLineFast(line, contentWidth);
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
    for (const seg of wrapLineFast(notice, contentWidth)) {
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
  preview?: ToolPreview;
  revision: number;
  callComponent?: ResponsiveLinesComponent;
  resultComponent?: ResponsiveLinesComponent;
  lastArgs?: unknown;
  lastStatusKey?: string;
  standaloneCall?: boolean;
  previewToolName?: string;
  previewArgs?: unknown;
  previewContent?: unknown;
  previewContentLen?: number;
  previewFirstText?: string;
  previewDetails?: unknown;
  previewIsPartial?: boolean;
  previewIsError?: boolean;
  previewDurationMs?: number;
  previewShowImages?: boolean;
  callRenderSig?: string;
  callRenderThemeToken?: object;
  callRenderArgs?: unknown;
  callRenderSettledDetails?: unknown;
  resultRenderSig?: string;
  resultRenderThemeToken?: object;
}

interface SettledRemoteOutcome {
  readonly status: PreviewStatus;
  readonly durationMs?: number;
  readonly details?: unknown;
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
  let cacheScope = services.renderCache?.scope();
  const activeScope = () => {
    if (!services.renderCache) return undefined;
    if (!cacheScope || !cacheScope.active) {
      cacheScope = services.renderCache.scope();
    }
    return cacheScope;
  };
  let rowSeq = 0;
  const activeCalls = new Set<string>();
  const settledCalls = new Map<string, SettledRemoteOutcome>();
  const recordSettled = (id: string, outcome: SettledRemoteOutcome) => {
    if (!id) return;
    if (settledCalls.size >= MAX_SETTLED_REMOTE_CALLS && !settledCalls.has(id)) {
      const oldest = settledCalls.keys().next().value;
      if (oldest !== undefined) settledCalls.delete(oldest);
    }
    settledCalls.set(id, outcome);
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
          recordSettled(item.toolCallId, {
            status: classifyRemoteFailureStatus(content, item.details, item.isError === true),
            durationMs: typeof item.durationMs === "number" ? item.durationMs : undefined,
            details: item.details,
          });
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
      recordSettled(event.toolCallId, {
        status: classifyRemoteFailureStatus(content, res?.details, event.isError === true),
        durationMs: typeof event.durationMs === "number" ? event.durationMs : undefined,
        details: res?.details,
      });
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
        const isNewComp = comp !== state.callComponent;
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
        const themeToken = getImmutableThemeToken(theme);
        const callRenderSig = [
          toolName,
          outputPad,
          standaloneCall ? "1" : "0",
          settled?.status ?? "",
          settled?.durationMs ?? "",
          state.preview ? state.revision : -1,
          context.isPartial !== false ? "1" : "0",
          context.isError ? "1" : "0",
          context.executionStarted ? "1" : "0",
          context.durationMs ?? "",
          context.showImages ? "1" : "0",
          isNoColor() ? "1" : "0",
          themeToken ? (theme.appearance ?? "") : "",
        ].join("\0");
        if (
          !isNewComp
          && themeToken !== undefined
          && state.callRenderThemeToken === themeToken
          && state.callRenderSig === callRenderSig
          && state.callRenderArgs === args
          && state.callRenderSettledDetails === settled?.details
        ) {
          return comp;
        }
        state.callRenderThemeToken = themeToken;
        state.callRenderSig = callRenderSig;
        state.callRenderArgs = args;
        state.callRenderSettledDetails = settled?.details;

        let fallbackPreview: ToolPreview | undefined;
        const isPartialCall = settled ? false : (context.isPartial ?? true);
        const isErrorCall = Boolean(context.isError);
        const executionStartedCall = Boolean(context.executionStarted);
        const durationCall = settled ? settled.durationMs : context.durationMs;
        const showImagesCall = context.showImages;
        const settledDetails = settled?.details;
        const settledStatus = settled?.status;
        comp.setRenderer((width) => {
          const safeWidth = normalizeWidth(width);
          if (safeWidth === 0) return [];
          const pad = resolveOutputPad(safeWidth, outputPad);
          const inner = safeWidth - pad * 2;
          const paint = createToolPaint(theme);
          let current = state.preview;
          if (!current) {
            fallbackPreview ??= prepareRemotePreview({
              toolName,
              args: rawArgs,
              result: settledDetails ? { details: settledDetails } : undefined,
              isPartial: isPartialCall,
              isError: isErrorCall,
              executionStarted: executionStartedCall,
              durationMs: durationCall,
              showImages: showImagesCall,
              statusOverride: settledStatus,
            });
            current = fallbackPreview;
          }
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
        const isNewComp = comp !== state.resultComponent;
        state.resultComponent = comp;
        const rowId = context.toolCallId || `remote-${++rowSeq}`;

        const resultObj = result as { content?: readonly { type: string; text?: string; data?: string; mimeType?: string }[]; details?: unknown };
        const effectiveDuration = opts.isPartial ? undefined : context.durationMs;
        const isError = Boolean(context.isError);
        const showImages = Boolean(context.showImages);

        const contentArr = resultObj?.content;
        const contentLen = Array.isArray(contentArr) ? contentArr.length : -1;
        const firstText = contentLen > 0 ? contentArr![0]?.text : undefined;

        let preview = state.preview;
        const previewMatches =
          preview !== undefined
          && state.previewToolName === toolName
          && state.previewArgs === context.args
          && state.previewContent === contentArr
          && state.previewContentLen === contentLen
          && state.previewFirstText === firstText
          && state.previewDetails === resultObj?.details
          && state.previewIsPartial === opts.isPartial
          && state.previewIsError === isError
          && state.previewDurationMs === effectiveDuration
          && state.previewShowImages === showImages;

        if (!previewMatches) {
          state.revision = (state.revision ?? 0) + 1;
          preview = prepareRemotePreview({
            toolName,
            args: context.args,
            result: resultObj,
            isPartial: opts.isPartial,
            isError,
            executionStarted: true,
            durationMs: effectiveDuration,
            showImages,
          });
          state.preview = preview;
          state.previewToolName = toolName;
          state.previewArgs = context.args;
          state.previewContent = contentArr;
          state.previewContentLen = contentLen;
          state.previewFirstText = firstText;
          state.previewDetails = resultObj?.details;
          state.previewIsPartial = opts.isPartial;
          state.previewIsError = isError;
          state.previewDurationMs = effectiveDuration;
          state.previewShowImages = showImages;
        }
        const revision = state.revision;
        const activePreview = preview!;

        const nextStatusKey = `${activePreview.label}\0${activePreview.status}\0${activePreview.durationMs ?? ""}`;
        const headingChanged = state.lastStatusKey !== nextStatusKey;
        state.lastStatusKey = nextStatusKey;
        if (headingChanged) {
          state.callRenderSig = undefined;
          state.callComponent?.invalidate();
        }

        const outputPad = normalizeOutputPad(context.outputPad);
        const hintCtx = context as Partial<HostKeybindingHints>;
        const expandKeys = typeof hintCtx.keyText === "function"
          ? hintCtx.keyText("app.tools.expand")
          : bindingText(services.getKeybindings?.(), "app.tools.expand");
        const includesSyntax = Boolean(opts.expanded && activePreview.prettyJsonLines?.length);
        const themeFp = getRemoteThemeKey(theme, skin, includesSyntax);
        const includeStatusPrefix = Boolean(state.standaloneCall);
        const themeToken = getImmutableThemeToken(theme);
        const resultRenderSig = [
          rowId,
          revision,
          activePreview.status,
          outputPad,
          opts.expanded ? "1" : "0",
          opts.isPartial ? "1" : "0",
          showImages ? "1" : "0",
          includeStatusPrefix ? "1" : "0",
          expandKeys,
          themeFp,
        ].join("\0");

        if (
          !isNewComp
          && themeToken !== undefined
          && state.resultRenderThemeToken === themeToken
          && state.resultRenderSig === resultRenderSig
        ) {
          return comp;
        }
        state.resultRenderThemeToken = themeToken;
        state.resultRenderSig = resultRenderSig;

        comp.setRenderer((width) => {
          const safeWidth = normalizeWidth(width);
          if (safeWidth === 0) return [];
          const pad = resolveOutputPad(safeWidth, outputPad);
          const inner = safeWidth - pad * 2;
          const scope = activeScope();
          const stateId = scope ? scope.identity(state) : -1;
          const getHighlightedJson = scope
            ? (lines: readonly string[]): readonly string[] => {
                const syntaxFp = getRemoteSyntaxKey(theme);
                const jsonKey = `remote-json\0${stateId}\0${revision}\0${syntaxFp}`;
                const computeJson = () => highlightCode(lines.join("\n"), "json");
                return scope.linesForRevision
                  ? scope.linesForRevision(`remote-json\0${rowId}\0${stateId}`, revision, jsonKey, computeJson)
                  : scope.lines(jsonKey, computeJson);
              }
            : undefined;
          const compute = () => padOutputLines(
            renderRemotePreviewBody({
              preview: activePreview,
              skin,
              theme,
              width: inner,
              expanded: opts.expanded,
              isPartial: opts.isPartial,
              showImages,
              expandKeys,
              surface: "transcript",
              includeStatusPrefix,
              getHighlightedJson,
            }),
            safeWidth,
            pad,
          );
          if (!scope) return compute();
          const layoutKey = [
            "remote-result",
            skin.cacheId,
            rowId,
            stateId,
            revision,
            activePreview.status,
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
            ? scope.linesForRevision(`remote\0${rowId}\0${stateId}`, revision, layoutKey, compute)
            : scope.lines(layoutKey, compute);
        }, { linesAlreadyFit: true });
        return comp;
      },
    };
  });
}
