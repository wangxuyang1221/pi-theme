import { isAbsolute, relative, sep } from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  getLanguageFromPath,
  highlightCode,
  type EditToolDetails,
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

import {
  ExecutionSettings,
  executionDefinitionCache,
  type CodexExecutionOptions,
} from "./execution-settings.js";
import {
  createLineHighlighter,
  getEditSyntaxFingerprint,
  getHighlightGrammarEpoch,
} from "./syntax-palette.js";
import { getThemeMemoToken, getToolThemeFingerprint } from "./theme-fingerprint.js";
import { isNoColor } from "./tool-preview-lines.js";
import { resolveKeyText, type HostKeybindingHints } from "./keybinding-hints.js";
import { sanitizeDiffSource } from "./diff-source.js";
import { BashGroups, type BashGroupRowState } from "./bash-groups.js";
import { ReadGroups } from "./read-groups.js";
import { ReadViewComponent } from "./read-view.js";
import { formatHomePath, normalizeOutputPad, padOutputLines, resolveOutputPad, type VisualRowCount } from "./layout.js";
import { ResponsiveLinesComponent } from "./responsive-lines.js";
import { ToolRenderCache, type RenderCacheScope } from "./render-cache.js";
import { createObservedWriteDefinition } from "./write-changes.js";
import { fileFailureStatus, toolStatusColor, type ToolFailureStatus, type ToolStatus } from "./tool-status.js";
import type { ReadMember } from "./read-groups.js";
import type { BashGroup } from "./bash-groups.js";

const MAX_DIFF_HIGHLIGHT_CHARS = 4096;
const MAX_PARSED_DIFF_CACHE_ENTRIES = 64;
const MAX_PARSED_DIFF_CACHE_CHARS = 65536;
const MAX_HIGHLIGHT_VARIANTS_PER_DIFF = 4;
const DISPLAY_DIFF_LINE_RE = /^\s*(\d+)(?:\s(.*))?$/u;
const UNIFIED_HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;

interface PreparedDiffEntry {
  readonly lines: readonly DisplayDiffLine[];
  readonly stats: DiffStats;
  readonly pureAddition: boolean;
}

const parsedDiffCache = new Map<string, PreparedDiffEntry>();
const highlightedByDiffLines = new WeakMap<readonly DisplayDiffLine[], Map<string, string[]>>();
const emptyComponents = new WeakSet<ResponsiveLinesComponent>();
const EMPTY_RENDERER = (): string[] => [];

function highlightDiffLineWith(
  text: string,
  highlightLine: (line: string) => string,
): string {
  let end = Math.min(text.length, MAX_DIFF_HIGHLIGHT_CHARS);
  if (end > 0 && end < text.length) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
  }
  const prefix = end === text.length ? text : text.slice(0, end);
  const highlightedPrefix = highlightLine(prefix);
  return end === text.length ? highlightedPrefix : highlightedPrefix + text.slice(end);
}

export interface ToolFactories {
  read: typeof createReadToolDefinition;
  edit: typeof createEditToolDefinition;
  write: typeof createWriteToolDefinition;
  bash: typeof createBashToolDefinition;
}

export interface ToolRenderServices {
  getExecutionOptions?: (ctx: ExtensionContext) => CodexExecutionOptions;
  getKeybindings?: () => Pick<KeybindingsManager, "getKeys"> | undefined;
  renderCache?: ToolRenderCache;
  readContextMessages?: (event: unknown, ctx: ExtensionContext) => Iterable<{ role: string; content?: unknown; toolCallId?: string; toolName?: string; isError?: boolean }>;
}

export interface DisplayDiffLine {
  kind: "context" | "removed" | "added" | "hunk";
  lineNumber: number | undefined;
  text: string;
  highlightedText?: string;
}

interface ReadState {
  callComponent?: ReadViewComponent;
}

interface WriteMetrics {
  content: string;
  lineCount: number;
}

export interface WriteState extends EditState {
  metrics?: WriteMetrics;
  status?: "pending" | "success" | "error";
  callComponent?: ResponsiveLinesComponent;
}

type MutationDiffDetails = Partial<EditToolDetails>;

export interface EditState {
  failureStatus?: ToolFailureStatus;
  settledStatus?: ToolStatus;
  cache?: RenderCacheScope;
  path?: string;
  settledTitle?: string;
  callComponent?: ResponsiveLinesComponent;
  preparedDetails?: MutationDiffDetails;
  preparedPatch?: string;
  preparedDiffText?: string;
  preparedPath?: string;
  preparedTheme?: Theme;
  preparedDiff?: readonly DisplayDiffLine[];
  preparedStats?: { added: number; removed: number };
  preparedPureAddition?: boolean;
  callRenderThemeToken?: object;
  callRenderPath?: string;
  callRenderOutputPad?: number;
  callRenderStarted?: boolean;
  callRenderNoColor?: boolean;
  callRenderAppearance?: string;
  resultRenderComponent?: ResponsiveLinesComponent;
  resultRenderThemeToken?: object;
  resultRenderDiff?: readonly DisplayDiffLine[];
  resultRenderValid?: boolean;
  resultRenderPath?: string;
  resultRenderTool?: MutationTool;
  resultRenderOutputPad?: number;
  resultRenderExpanded?: boolean;
  resultRenderExpandKeys?: string;
  resultRenderNoColor?: boolean;
  resultRenderAppearance?: string;
  resultRenderGrammar?: string;
}

interface BashState extends BashGroupRowState {
  callComponent?: ResponsiveLinesComponent;
  wasBashFollower?: boolean;
  callRenderThemeToken?: object;
  callRenderGroup?: BashGroup;
  callRenderExpanded?: boolean;
  callRenderOutputPad?: number;
  callRenderExpandKeys?: string;
  callRenderNoColor?: boolean;
  callRenderAppearance?: string;
}

const DEFAULT_FACTORIES: ToolFactories = {
  read: createReadToolDefinition,
  edit: createEditToolDefinition,
  write: createWriteToolDefinition,
  bash: createBashToolDefinition,
};

export interface GroupLayout {
  read(member: ReadMember, expanded: boolean, theme: Theme, width: number, expandKeys: string): string[];
  bash(group: BashGroup, expanded: boolean, theme: Theme, width: number, expandKeys: string): string[];
}

export interface ToolLayout extends GroupLayout {
  editHeading(state: EditState, path: string, theme: Theme, width: number, started: boolean): string;
  writeHeading(state: WriteState, path: string, theme: Theme, width: number, started: boolean): string;
  failureTitle?(action: string, path: string, theme: Theme, status: ToolFailureStatus): string;
  successTitle?(action: string, path: string, theme: Theme, stats?: DiffStats): string;
  notice(text: string, color: ReturnType<typeof toolStatusColor> | "dim", theme: Theme, width: number): string;
  applied(theme: Theme, width: number): string;
  writeSummary?(path: string, lineCount: number, theme: Theme, width: number): string;
  collapsedLines(tool: MutationTool, pureAddition: boolean): number;
  diff(input: DiffView): string[];
}

declare const sourceLineCountBrand: unique symbol;

/** Nominal count of hidden source diff lines (not interchangeable with wrapped visual rows). */
export type SourceLineCount = number & { readonly [sourceLineCountBrand]: true };

export type { VisualRowCount };

type MutationTool = "edit" | "write";
type DiffStats = { added: number; removed: number };

export interface DiffView {
  tool: MutationTool;
  path: string;
  visible: readonly DisplayDiffLine[];
  allLines: readonly DisplayDiffLine[];
  collapsedLimit: number;
  highlighted: readonly string[];
  stats: DiffStats;
  pureAddition: boolean;
  expanded: boolean;
  theme: Theme;
  width: number;
  expandKeys: string;
}

/** Count source diff lines omitted after the visible prefix. */
export function countHiddenSourceLines(
  allLines: readonly DisplayDiffLine[],
  visible: readonly DisplayDiffLine[],
): SourceLineCount {
  return Math.max(0, allLines.length - visible.length) as SourceLineCount;
}

/**
 * Collapse wrapped diff display rows to `limit` and compute exact hidden visual rows,
 * including wrapped rows for any trailing source lines beyond `visibleCount`.
 */
export function collapseVisualDiffRows(
  rendered: readonly string[],
  allLines: readonly DisplayDiffLine[],
  visibleCount: number,
  limit: number,
  countTrailingRows: (startIndex: number) => VisualRowCount,
): { lines: string[]; hiddenRows: VisualRowCount } {
  const hasTrailingSource = allLines.length > visibleCount;
  if (!hasTrailingSource && rendered.length <= limit) {
    return { lines: [...rendered], hiddenRows: 0 as VisualRowCount };
  }
  const capped = rendered.slice(0, limit);
  const trailingRows = hasTrailingSource ? countTrailingRows(visibleCount) : 0;
  const hiddenRows = (Math.max(0, rendered.length - capped.length) + trailingRows) as VisualRowCount;
  return { lines: capped, hiddenRows };
}

export function registerTools(
  layout: ToolLayout,
  pi: ExtensionAPI,
  factories: ToolFactories = DEFAULT_FACTORIES,
  services: ToolRenderServices = {},
): ReadonlyMap<string, ToolRenderers> {
  const getReadDefinition = createDefinitionCache(factories.read);
  const getEditDefinition = createDefinitionCache(factories.edit);
  // Injected factories may target remote filesystems; never probe local paths for them.
  const getWriteDefinition = createDefinitionCache((cwd: string) => factories.write === createWriteToolDefinition
    ? createObservedWriteDefinition(cwd)
    : factories.write(cwd));
  const getBashDefinition = createDefinitionCache(factories.bash);
  const executionSettings = new ExecutionSettings(services.getExecutionOptions);
  const configuredRead = executionDefinitionCache(executionSettings, (cwd, options) => factories.read(cwd, options.read));
  const configuredBash = executionDefinitionCache(executionSettings, (cwd, options) => factories.bash(cwd, options.bash));
  const renderCache = services.renderCache ?? new ToolRenderCache();
  const bashGroups = new BashGroups(renderCache);
  const readGroups = new ReadGroups(renderCache, formatToolPath);

  const resetRendering = () => {
    renderCache.clear();
    bashGroups.reset();
    readGroups.reset();
    lastMessageContent = undefined;
    lastContentLength = -1;
  };
  const readSnapshot = (event: unknown, ctx: ExtensionContext) => {
    if (!services.readContextMessages) return undefined;
    const messages = services.readContextMessages(event, ctx);
    return Array.isArray(messages) ? messages : [...messages];
  };
  const rebuildGroups = (event: unknown, ctx: ExtensionContext) => {
    resetRendering();
    const messages = ctx?.mode === "tui" ? readSnapshot(event, ctx) : undefined;
    bashGroups.reset(ctx, false, messages);
    readGroups.reset(ctx, false, messages);
  };
  let firstSessionStart = true;
  let lastMessageContent: unknown[] | undefined;
  let lastContentLength = -1;
  const handleFastMessageDelta = (event: { message: { role: string; content?: unknown }; assistantMessageEvent?: { type?: string; contentIndex?: number } }): boolean => {
    const sub = event.assistantMessageEvent;
    if (!sub || event.message.role !== "assistant" || !Array.isArray(event.message.content)) return false;
    if (event.message.content !== lastMessageContent || event.message.content.length !== lastContentLength) return false;
    const index = sub.contentIndex;
    if (typeof index !== "number") return false;
    const block = event.message.content[index] as { type?: unknown; name?: unknown; id?: unknown; arguments?: unknown } | undefined;
    if (block === undefined) return false;
    if (
      sub.type === "text_start"
      || sub.type === "text_delta"
      || sub.type === "text_end"
      || sub.type === "thinking_start"
      || sub.type === "thinking_delta"
      || sub.type === "thinking_end"
    ) {
      return block.type !== "toolCall";
    }
    if (sub.type === "toolcall_delta" && block.type === "toolCall" && typeof block.id === "string") {
      // bashGroups never reads toolCall arguments; readGroups only tracks arguments for `read`.
      if (block.name !== "read") return true;
      if (readGroups.updateArgs(block.id, block.arguments)) return true;
      readGroups.discover(event.message);
      return true;
    }
    return false;
  };
  pi.on("session_start", (event, ctx) => {
    executionSettings.clear();
    // Reload builds the new instance's history rows before emitting session_start.
    // Keep those fresh scopes and discover their ownership without reviving old instances.
    if (firstSessionStart) {
      const messages = ctx?.mode === "tui" ? readSnapshot(event, ctx) : undefined;
      bashGroups.reset(ctx, true, messages);
      readGroups.reset(ctx, true, messages);
      lastMessageContent = undefined;
      lastContentLength = -1;
    } else rebuildGroups(event, ctx);
    firstSessionStart = false;
  });
  pi.on("session_tree", rebuildGroups);
  pi.on("session_compact", rebuildGroups);
  pi.on("session_shutdown", () => { executionSettings.clear(); resetRendering(); });
  pi.on("message_start", (event, ctx) => {
    if (ctx?.mode === "tui") {
      bashGroups.discover(event.message, true);
      readGroups.discover(event.message, true);
      lastMessageContent = event.message.role === "assistant" && Array.isArray(event.message.content) ? event.message.content : undefined;
      lastContentLength = lastMessageContent?.length ?? -1;
    }
  });
  pi.on("message_update", (event, ctx) => {
    if (ctx?.mode === "tui") {
      if (handleFastMessageDelta(event)) return;
      bashGroups.discover(event.message);
      readGroups.discover(event.message);
      lastMessageContent = event.message.role === "assistant" && Array.isArray(event.message.content) ? event.message.content : undefined;
      lastContentLength = lastMessageContent?.length ?? -1;
    }
  });
  pi.on("message_end", (event, ctx) => {
    if (ctx?.mode === "tui") {
      bashGroups.discover(event.message);
      readGroups.discover(event.message);
      lastMessageContent = undefined;
      lastContentLength = -1;
      if (event.message.role === "toolResult" && event.message.toolName === "read") {
        readGroups.result(event.message.toolCallId, event.message, "message", event.message.isError);
      }
    }
  });
  pi.on("tool_execution_start", (event, ctx) => {
    if (ctx.mode === "tui" && event.toolName === "read") readGroups.start(event.toolCallId, event.args);
  });
  pi.on("tool_execution_update", (event, ctx) => {
    if (ctx.mode === "tui" && event.toolName === "read") {
      readGroups.start(event.toolCallId, event.args);
      readGroups.result(event.toolCallId, event.partialResult, "partial", false);
    }
  });
  pi.on("tool_execution_end", (event, ctx) => {
    if (ctx.mode === "tui" && event.toolName === "read") readGroups.result(event.toolCallId, event.result, "execution", event.isError);
  });

  const baseRead = getReadDefinition(process.cwd());
  const readTool: typeof baseRead = {
    ...baseRead,
    renderShell: "self",
    execute(toolCallId, params, signal, onUpdate, ctx) {
      const definition = factories.read === createReadToolDefinition ? configuredRead(ctx) : getReadDefinition(ctx.cwd);
      return definition.execute(toolCallId, params, signal, onUpdate, ctx);
    },
    renderCall(args, theme, context) {
      const state = context.state as unknown as ReadState;
      const view = readGroups.bind(context);
      view.updateCall(context);
      const component = state.callComponent ??= new ReadViewComponent(view.current, layout.read);
      component.update(context.expanded, theme, context.outputPad, formatExpandKeys(services, context));
      return component;
    },
    renderResult(result, options, theme, context) {
      readGroups.bind(context).updateResult(result, options.isPartial, context.isError);
      return getEmptyComponent(context.lastComponent);
    },
  };
  pi.registerTool(readTool);

  const baseEdit = getEditDefinition(process.cwd());
  const editTool: typeof baseEdit = {
    ...baseEdit,
    renderShell: "self",
    execute(toolCallId, params, signal, onUpdate, ctx) {
      return getEditDefinition(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
    },
    renderCall(args, theme, context) {
      const state = context.state as unknown as EditState;
      const path = formatToolPath(args.path, context.cwd);
      const outputPad = normalizeOutputPad(context.outputPad);
      const pathChanged = state.path !== path;
      if (pathChanged) {
        state.path = path;
        state.settledTitle = undefined;
      }
      const component = getResponsiveComponent(context.lastComponent ?? state.callComponent);
      const isNewComp = component !== state.callComponent;
      state.callComponent = component;
      const themeToken = getThemeMemoToken(theme);
      const noColor = isNoColor();
      const appearance = themeToken ? (theme.appearance ?? "") : undefined;
      if (
        !isNewComp
        && !pathChanged
        && themeToken !== undefined
        && state.callRenderThemeToken === themeToken
        && state.callRenderPath === path
        && state.callRenderOutputPad === outputPad
        && state.callRenderStarted === context.executionStarted
        && state.callRenderNoColor === noColor
        && state.callRenderAppearance === appearance
      ) {
        return component;
      }
      state.callRenderThemeToken = themeToken;
      state.callRenderPath = path;
      state.callRenderOutputPad = outputPad;
      state.callRenderStarted = context.executionStarted;
      state.callRenderNoColor = noColor;
      state.callRenderAppearance = appearance;
      emptyComponents.delete(component);
      const started = context.executionStarted;
      component.setRenderer(
        (width) => {
          const pad = resolveOutputPad(width, outputPad);
          const innerWidth = width - pad * 2;
          return padOutputLines([layout.editHeading(state, path, theme, innerWidth, started)], width, pad);
        },
        { linesAlreadyFit: true },
      );
      return component;
    },
    renderResult(result, options, theme, context) {
      const state = context.state as unknown as EditState;
      const path = state.path ?? formatToolPath(context.args.path, context.cwd);
      return renderMutationResult(layout, state, result, result.details, options, path, "Edited", "edit",
        theme, context, renderCache, formatExpandKeys(services, context));
    },
  };
  pi.registerTool(editTool);

  const baseWrite = getWriteDefinition(process.cwd());
  const writeTool: ReturnType<typeof createObservedWriteDefinition> = {
    ...baseWrite,
    renderShell: "self",
    execute(toolCallId, params, signal, onUpdate, ctx) {
      return getWriteDefinition(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
    },
    renderCall(args, theme, context) {
      const state = context.state as unknown as WriteState;
      const path = formatToolPath(args.path, context.cwd);
      const outputPad = normalizeOutputPad(context.outputPad);
      // Throw in the slot callback, never from the deferred component paint.
      if (context.argsComplete && typeof args.content !== "string") throw new TypeError();
      const component = getResponsiveComponent(context.lastComponent ?? state.callComponent);
      const isNewComp = component !== state.callComponent;
      state.callComponent = component;
      const themeToken = getThemeMemoToken(theme);
      const noColor = isNoColor();
      const appearance = themeToken ? (theme.appearance ?? "") : undefined;
      if (
        !isNewComp
        && themeToken !== undefined
        && state.callRenderThemeToken === themeToken
        && state.callRenderPath === path
        && state.callRenderOutputPad === outputPad
        && state.callRenderStarted === context.executionStarted
        && state.callRenderNoColor === noColor
        && state.callRenderAppearance === appearance
      ) {
        return component;
      }
      state.callRenderThemeToken = themeToken;
      state.callRenderPath = path;
      state.callRenderOutputPad = outputPad;
      state.callRenderStarted = context.executionStarted;
      state.callRenderNoColor = noColor;
      state.callRenderAppearance = appearance;
      emptyComponents.delete(component);
      const started = context.executionStarted;
      component.setRenderer((width) => {
        const pad = resolveOutputPad(width, outputPad);
        const innerWidth = width - pad * 2;
        return padOutputLines([layout.writeHeading(state, path, theme, innerWidth, started)], width, pad);
      }, { linesAlreadyFit: true });
      return component;
    },
    renderResult(result, options, theme, context) {
      const state = context.state as unknown as WriteState;
      const outputPad = normalizeOutputPad(context.outputPad);
      state.status = options.isPartial ? "pending" : context.isError ? "error" : "success";
      const change = result.details?.codexWrite;
      if (state.status === "success" && change?.version === 1) {
        state.metrics = undefined;
        return renderMutationResult(layout, state, result, change, options,
          formatToolPath(context.args.path, context.cwd), change.action ?? "Write", "write",
          theme, context, renderCache, formatExpandKeys(services, context));
      }
      state.settledTitle = undefined;
      if (state.status === "success") {
        const content = context.args.content;
        state.metrics = typeof content === "string" ? getWriteMetrics(state, content) : undefined;
      }
      state.callComponent?.invalidate();
      const error = state.status === "error" ? getMutationFailure(result.content, "Write failed") : undefined;
      state.failureStatus = error?.status;
      state.settledStatus = state.status === "error" ? (error?.status ?? "failed") : state.status === "success" ? "completed" : undefined;
      return updateComponent(context.lastComponent, (width) => {
        const pad = resolveOutputPad(width, outputPad);
        const inner = width - pad * 2;
        if (error !== undefined) {
          return padOutputLines([layout.notice(error.text, toolStatusColor(error.status), theme, inner)], width, pad);
        }
        if (layout.writeSummary && state.status === "success" && state.metrics) {
          const path = formatToolPath(context.args.path, context.cwd);
          return padOutputLines([layout.writeSummary(path, state.metrics.lineCount, theme, inner)], width, pad);
        }
        return [];
      });
    },
  };
  pi.registerTool(writeTool);

  const baseBash = getBashDefinition(process.cwd());
  const bashTool: typeof baseBash = {
    ...baseBash,
    renderShell: "self",
    execute(toolCallId, params, signal, onUpdate, ctx) {
      const definition = factories.bash === createBashToolDefinition ? configuredBash(ctx) : getBashDefinition(ctx.cwd);
      return definition.execute(toolCallId, params, signal, onUpdate, ctx);
    },
    renderCall(args, theme, context) {
      const state = context.state as unknown as BashState;
      const component = getResponsiveComponent(context.lastComponent ?? state.callComponent);
      const isNewComp = component !== state.callComponent;
      state.callComponent = component;
      const member = bashGroups.bind(context as unknown as Parameters<BashGroups["bind"]>[0]);
      bashGroups.updateCall(member, context, component);
      const isFollower = member.group.members[0] !== member;
      if (isFollower && !isNewComp && state.wasBashFollower) {
        return component;
      }
      const outputPad = normalizeOutputPad(context.outputPad);
      const expandKeys = formatExpandKeys(services, context);
      const themeToken = getThemeMemoToken(theme);
      const noColor = isNoColor();
      const appearance = themeToken ? (theme.appearance ?? "") : undefined;
      if (
        !isNewComp
        && !isFollower
        && state.wasBashFollower === false
        && themeToken !== undefined
        && state.callRenderThemeToken === themeToken
        && state.callRenderGroup === member.group
        && state.callRenderExpanded === context.expanded
        && state.callRenderOutputPad === outputPad
        && state.callRenderExpandKeys === expandKeys
        && state.callRenderNoColor === noColor
        && state.callRenderAppearance === appearance
      ) {
        return component;
      }
      state.wasBashFollower = isFollower;
      state.callRenderThemeToken = themeToken;
      state.callRenderGroup = member.group;
      state.callRenderExpanded = context.expanded;
      state.callRenderOutputPad = outputPad;
      state.callRenderExpandKeys = expandKeys;
      state.callRenderNoColor = noColor;
      state.callRenderAppearance = appearance;
      emptyComponents.delete(component);
      const expanded = context.expanded;
      component.setRenderer((width) => {
        if (member.group.members[0] !== member) return [];
        const pad = resolveOutputPad(width, outputPad);
        return padOutputLines(
          layout.bash(member.group, expanded, theme, width - pad * 2, expandKeys),
          width,
          pad,
        );
      }, { linesAlreadyFit: true });
      return component;
    },
    renderResult(result, options, theme, context) {
      const member = bashGroups.bind(context as unknown as Parameters<BashGroups["bind"]>[0]);
      bashGroups.updateResult(member, result);
      return getEmptyComponent(context.lastComponent);
    },
  };
  pi.registerTool(bashTool);
  return new Map<string, ToolRenderers>([["read", readTool as unknown as ToolRenderers], ["edit", editTool as unknown as ToolRenderers], ["write", writeTool as unknown as ToolRenderers], ["bash", bashTool as unknown as ToolRenderers]]);
}

export function parseDisplayDiff(diff: string): DisplayDiffLine[] {
  const parsed: DisplayDiffLine[] = [];
  const totalLen = diff.length;
  let pos = 0;
  while (pos <= totalLen) {
    let nl = diff.indexOf("\n", pos);
    const isLast = nl === -1;
    if (isLast) nl = totalLen;
    const raw = pos === 0 && isLast ? diff : diff.slice(pos, nl);
    pos = nl + 1;
    const line = sanitizeDiffSource(raw);
    if (isLast && line.length === 0) break;

    const firstCode = line.charCodeAt(0);
    const kind: DisplayDiffLine["kind"] = firstCode === 0x2b
      ? "added"
      : firstCode === 0x2d
        ? "removed"
        : "context";
    const body = firstCode === 0x2b || firstCode === 0x2d || firstCode === 0x20
      ? line.slice(1)
      : line;

    // Fast inline scan for /^\s*(\d+)(?:\s(.*))?$/ on ASCII spaces/tabs + digits.
    const bodyLen = body.length;
    let i = 0;
    while (i < bodyLen) {
      const c = body.charCodeAt(i);
      if (c === 0x20 || c === 0x09) i++;
      else break;
    }
    const firstNonWs = i < bodyLen ? body.charCodeAt(i) : -1;
    let needsRegexFallback = firstNonWs >= 0x80 || firstNonWs === 0x0b || firstNonWs === 0x0c || firstNonWs === 0x0d;
    if (!needsRegexFallback && firstNonWs >= 0x30 && firstNonWs <= 0x39) {
      let num = firstNonWs - 0x30;
      i++;
      while (i < bodyLen) {
        const c = body.charCodeAt(i);
        if (c >= 0x30 && c <= 0x39) {
          num = num * 10 + (c - 0x30);
          i++;
        } else {
          break;
        }
      }
      if (i === bodyLen) {
        parsed.push({ kind, lineNumber: num, text: "" });
        if (isLast) break;
        continue;
      }
      const sep = body.charCodeAt(i);
      if (sep === 0x20 || sep === 0x09) {
        parsed.push({ kind, lineNumber: num, text: body.slice(i + 1) });
        if (isLast) break;
        continue;
      }
      if (sep >= 0x80 || sep === 0x0b || sep === 0x0c || sep === 0x0d) {
        needsRegexFallback = true;
      }
    }

    if (needsRegexFallback) {
      const match = DISPLAY_DIFF_LINE_RE.exec(body);
      if (match) {
        parsed.push({
          kind,
          lineNumber: Number.parseInt(match[1] ?? "", 10),
          text: match[2] ?? "",
        });
        if (isLast) break;
        continue;
      }
    }

    if (kind === "context" && body.trim() === "...") {
      parsed.push({ kind: "hunk", lineNumber: undefined, text: "⋮" });
    } else {
      parsed.push({
        kind,
        lineNumber: undefined,
        text: body.trimStart(),
      });
    }
    if (isLast) break;
  }
  return parsed;
}

export function parseUnifiedPatch(patch: string): DisplayDiffLine[] {
  const parsed: DisplayDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let hunkCount = 0;
  let inHunk = false;

  const totalLen = patch.length;
  let pos = 0;
  while (pos <= totalLen) {
    let nl = patch.indexOf("\n", pos);
    const isLast = nl === -1;
    if (isLast) nl = totalLen;
    const line = pos === 0 && isLast ? patch : patch.slice(pos, nl);
    pos = nl + 1;

    if (line.charCodeAt(0) === 0x40 && line.charCodeAt(1) === 0x40) {
      const hunk = UNIFIED_HUNK_RE.exec(line);
      if (hunk) {
        if (hunkCount > 0) {
          parsed.push({ kind: "hunk", lineNumber: undefined, text: "⋮" });
        }
        oldLine = Number.parseInt(hunk[1] ?? "0", 10);
        newLine = Number.parseInt(hunk[2] ?? "0", 10);
        hunkCount += 1;
        inHunk = true;
        if (isLast) break;
        continue;
      }
    }
    if (!inHunk || (line.charCodeAt(0) === 0x5c && line.startsWith("\\ No newline at end of file"))) {
      if (isLast) break;
      continue;
    }

    const marker = line.charCodeAt(0);
    if (marker === 0x2d) {
      parsed.push({ kind: "removed", lineNumber: oldLine, text: sanitizeDiffSource(line.slice(1)) });
      oldLine += 1;
    } else if (marker === 0x2b) {
      parsed.push({ kind: "added", lineNumber: newLine, text: sanitizeDiffSource(line.slice(1)) });
      newLine += 1;
    } else if (marker === 0x20) {
      parsed.push({ kind: "context", lineNumber: newLine, text: sanitizeDiffSource(line.slice(1)) });
      oldLine += 1;
      newLine += 1;
    }
    if (isLast) break;
  }

  return parsed;
}

export function highlightDiffLine(text: string, language: string): string {
  let end = Math.min(text.length, MAX_DIFF_HIGHLIGHT_CHARS);
  const last = text.charCodeAt(end - 1);
  if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
  const prefix = text.slice(0, end);
  return (highlightCode(prefix, language)[0] ?? prefix) + text.slice(end);
}

export function getDisplayLineNumberWidth(lines: readonly DisplayDiffLine[]): number {
  let maxLine = 0;
  let minLine = 0;
  for (const line of lines) {
    const n = line.lineNumber;
    if (n === undefined) continue;
    if (n > maxLine) maxLine = n;
    else if (n < minLine) minLine = n;
  }
  const maxWidth = maxLine > 0 ? String(maxLine).length : 1;
  return minLine < 0 ? Math.max(maxWidth, String(minLine).length) : maxWidth;
}

function createDefinitionCache<T>(factory: (cwd: string) => T): (cwd: string) => T {
  const definitions = new Map<string, T>();
  return (cwd) => {
    const cached = definitions.get(cwd);
    if (cached) return cached;
    const definition = factory(cwd);
    definitions.set(cwd, definition);
    return definition;
  };
}

function getResponsiveComponent(previous: Component | undefined): ResponsiveLinesComponent {
  return previous instanceof ResponsiveLinesComponent
    ? previous
    : new ResponsiveLinesComponent();
}

function getEmptyComponent(previous: Component | undefined): ResponsiveLinesComponent {
  if (previous instanceof ResponsiveLinesComponent && emptyComponents.has(previous)) {
    return previous;
  }
  const component = getResponsiveComponent(previous);
  component.setRenderer(EMPTY_RENDERER, { linesAlreadyFit: true });
  emptyComponents.add(component);
  return component;
}

function updateComponent(
  previous: Component | undefined,
  renderer: (width: number) => string[],
): ResponsiveLinesComponent {
  const component = getResponsiveComponent(previous);
  emptyComponents.delete(component);
  component.setRenderer(
    renderer,
    { linesAlreadyFit: true },
  );
  return component;
}

function renderMutationResult(
  layout: ToolLayout,
  state: EditState,
  result: { content: Array<{ type: string; text?: string }> },
  details: MutationDiffDetails | undefined,
  options: { expanded: boolean; isPartial: boolean },
  path: string,
  action: string,
  tool: "write" | "edit",
  theme: Theme,
  context: { isError: boolean; lastComponent?: Component; outputPad?: number },
  renderCache: ToolRenderCache,
  expandKeys: string,
): ResponsiveLinesComponent {
  const outputPad = normalizeOutputPad(context.outputPad);
  const updateHeading = (status?: ToolStatus, title?: string) => {
    if (state.settledStatus !== status || state.settledTitle !== title) {
      state.settledStatus = status;
      state.settledTitle = title;
      state.callComponent?.invalidate();
    }
  };
  if (options.isPartial) {
    updateHeading();
    state.resultRenderValid = false;
    return getEmptyComponent(context.lastComponent);
  }
  const failure = tool === "write" ? "Write failed" : "Edit failed";
  const error = context.isError ? getMutationFailure(result.content, failure) : undefined;
  state.failureStatus = error?.status;
  if (error !== undefined) {
    state.resultRenderValid = false;
    updateHeading(error.status, layout.failureTitle?.(failure, path, theme, error.status));
    const color = toolStatusColor(error.status);
    return updateComponent(context.lastComponent, (width) => {
      const pad = resolveOutputPad(width, outputPad);
      const inner = width - pad * 2;
      return padOutputLines([layout.notice(error.text, color, theme, inner)], width, pad);
    });
  }
  state.cache ??= renderCache.scope();
  const diff = details && (details.patch || details.diff) ? getPreparedEditDiff(state, details) : undefined;
  updateHeading("completed", layout.successTitle?.(action, path, theme, diff ? state.preparedStats : undefined));
  if (tool === "write" && !diff) {
    state.resultRenderValid = false;
    return updateComponent(context.lastComponent, (width) => {
      const pad = resolveOutputPad(width, outputPad);
      const inner = width - pad * 2;
      return padOutputLines([layout.notice("Diff unavailable", "dim", theme, inner)], width, pad);
    });
  }
  const component = getResponsiveComponent(context.lastComponent);
  const themeToken = getThemeMemoToken(theme);
  const noColor = isNoColor();
  const appearance = themeToken ? (theme.appearance ?? "") : "";
  const grammar = themeToken ? getHighlightGrammarEpoch(theme) : "";
  if (
    state.resultRenderValid
    && component === state.resultRenderComponent
    && themeToken !== undefined
    && state.resultRenderThemeToken === themeToken
    && state.resultRenderDiff === diff
    && state.resultRenderPath === path
    && state.resultRenderTool === tool
    && state.resultRenderOutputPad === outputPad
    && state.resultRenderExpanded === options.expanded
    && state.resultRenderExpandKeys === expandKeys
    && state.resultRenderNoColor === noColor
    && state.resultRenderAppearance === appearance
    && state.resultRenderGrammar === grammar
  ) {
    return component;
  }
  state.resultRenderValid = true;
  state.resultRenderComponent = component;
  state.resultRenderThemeToken = themeToken;
  state.resultRenderDiff = diff;
  state.resultRenderPath = path;
  state.resultRenderTool = tool;
  state.resultRenderOutputPad = outputPad;
  state.resultRenderExpanded = options.expanded;
  state.resultRenderExpandKeys = expandKeys;
  state.resultRenderNoColor = noColor;
  state.resultRenderAppearance = appearance;
  state.resultRenderGrammar = grammar;
  const expanded = options.expanded;
  emptyComponents.delete(component);
  component.setRenderer((width) => {
    const pad = resolveOutputPad(width, outputPad);
    return padOutputLines(
      getEditResultLayout(layout, state, diff, expanded, path, theme, width - pad * 2, expandKeys, tool),
      width,
      pad,
    );
  }, { linesAlreadyFit: true });
  return component;
}

function getMutationFailure(content: Array<{ type: string; text?: string }>, fallback: string): { text: string; status: ToolFailureStatus } {
  // Reuse the captured text for classification and preview; do not invoke result getters twice.
  const single = content.length === 1 && content[0]?.type === "text" ? content[0].text : undefined;
  const captured = single === undefined ? content : [{ type: "text", text: single }];
  return {
    status: fileFailureStatus(captured),
    text: firstLine(extractText(captured)) || fallback,
  };
}

function formatToolPath(path: string, cwd: string): string {
  if (!path) return "";
  if (!isAbsolute(path)) return path;

  const relativePath = relative(cwd, path);
  if (
    relativePath.length > 0
    && relativePath !== ".."
    && !relativePath.startsWith(`..${sep}`)
    && !isAbsolute(relativePath)
  ) {
    return relativePath;
  }
  if (relativePath === "") return ".";
  return formatHomePath(path);
}

function getEditResultThemeFingerprint(theme: Theme): string {
  return [
    theme.fg("warning", "x"),
    theme.fg("error", "x"),
    theme.fg("success", "x"),
    theme.fg("dim", "x"),
    theme.fg("muted", "x"),
    theme.fg("text", "x"),
    theme.fg("accent", "x"),
    theme.fg("borderMuted", "x"),
    theme.fg("toolTitle", "x"),
    theme.bold("x"),
    theme.getFgAnsi("toolDiffContext"),
    theme.getBgAnsi("toolSuccessBg"),
    theme.getBgAnsi("toolErrorBg"),
    typeof theme.getColorMode === "function" ? theme.getColorMode() : "",
    isNoColor() ? "1" : "0",
  ].join("\0");
}

function getEditResultLayout(
  layout: ToolLayout,
  state: EditState,
  diffLines: readonly DisplayDiffLine[] | undefined,
  expanded: boolean,
  path: string,
  theme: Theme,
  width: number,
  expandKeys: string,
  tool: MutationTool,
): string[] {
  if (!diffLines) return [layout.applied(theme, width)];
  const cache = state.cache!;
  const syntaxKey = getEditSyntaxFingerprint(theme);
  const themeToken = getThemeMemoToken(theme);
  const themeKey = themeToken !== undefined
    ? getToolThemeFingerprint(theme)
    : getEditResultThemeFingerprint(theme);
  const key = `edit-layout\0${cache.identity(diffLines)}\0${width}\0${expanded ? "1" : "0"}\0${path}\0${tool}\0${themeKey}\0${syntaxKey}\0${expandKeys}`;
  return cache.lines(key, () => renderEditResult(layout, diffLines, state.preparedStats!, state.preparedPureAddition ?? diffLines.every(line => line.kind === "added" || line.kind === "hunk"), expanded, path, theme, themeToken, width, cache, syntaxKey, expandKeys, tool));
}

function getHighlightedDiffLines(
  diffLines: readonly DisplayDiffLine[],
  visible: readonly DisplayDiffLine[],
  language: string | undefined,
  theme: Theme,
  themeToken: object | undefined,
  syntaxKey: string,
  cache: RenderCacheScope,
  path: string,
): readonly string[] {
  const count = visible.length;
  if (count === 0) return [];
  if (!language) {
    const plain = new Array<string>(count);
    for (let i = 0; i < count; i++) plain[i] = visible[i]!.text;
    return plain;
  }

  // Width-independent highlighted diff cache keyed by (diffLines identity, language, syntaxKey, noColor)
  // so 120 -> 100 -> 80 resizes and dark <-> light switches skip 100% of highlight.js work.
  if (themeToken !== undefined) {
    const variantKey = `${language}\0${syntaxKey}\0${isNoColor() ? "1" : "0"}`;
    let byVariant = highlightedByDiffLines.get(diffLines);
    let cached = byVariant?.get(variantKey);
    if (cached && cached.length >= count) {
      return cached;
    }
    const highlightLine = createLineHighlighter(language, theme, syntaxKey);
    const prevLen = cached ? cached.length : 0;
    const out = new Array<string>(count);
    for (let i = 0; i < prevLen; i++) out[i] = cached![i]!;
    for (let i = prevLen; i < count; i++) {
      const line = visible[i]!;
      out[i] = line.kind === "hunk" ? line.text : highlightDiffLineWith(line.text, highlightLine);
    }
    if (!byVariant) {
      byVariant = new Map();
      highlightedByDiffLines.set(diffLines, byVariant);
    } else if (byVariant.size >= MAX_HIGHLIGHT_VARIANTS_PER_DIFF && !byVariant.has(variantKey)) {
      const oldest = byVariant.keys().next().value;
      if (oldest !== undefined) byVariant.delete(oldest);
    }
    byVariant.set(variantKey, out);
    return out;
  }

  const highlightLine = createLineHighlighter(language, theme, syntaxKey);
  return cache.prefix(`edit-syntax\0${cache.identity(diffLines)}\0${path}\0${syntaxKey}`, count, (index) => {
    const line = visible[index]!;
    if (line.kind === "hunk") return line.text;
    return highlightDiffLineWith(line.text, highlightLine);
  });
}

function renderEditResult(
  layout: ToolLayout,
  diffLines: readonly DisplayDiffLine[],
  stats: DiffStats,
  pureAddition: boolean,
  expanded: boolean,
  path: string,
  theme: Theme,
  themeToken: object | undefined,
  width: number,
  cache: RenderCacheScope,
  syntaxKey: string,
  expandKeys: string,
  tool: MutationTool,
): string[] {
  const collapsedLimit = layout.collapsedLines(tool, pureAddition);
  const maximum = expanded ? diffLines.length : collapsedLimit;
  const visible = maximum >= diffLines.length ? diffLines : diffLines.slice(0, maximum);
  const language = getLanguageFromPath(path);
  const highlighted = getHighlightedDiffLines(diffLines, visible, language, theme, themeToken, syntaxKey, cache, path);

  return layout.diff({
    tool, path, visible, allLines: diffLines, collapsedLimit, highlighted, stats, pureAddition, expanded,
    theme, width, expandKeys,
  });
}

function formatExpandKeys(services: ToolRenderServices, context: object): string {
  return resolveKeyText(
    context as Partial<HostKeybindingHints>,
    services.getKeybindings?.(),
    "app.tools.expand",
  );
}

function parseEditDiff(details: MutationDiffDetails): DisplayDiffLine[] {
  if (details.patch) {
    const parsed = parseUnifiedPatch(details.patch);
    if (parsed.length > 0) return parsed;
  }
  return parseDisplayDiff(details.diff ?? "");
}

function getPreparedEditDiff(
  state: EditState,
  details: MutationDiffDetails,
): readonly DisplayDiffLine[] {
  if (
    state.preparedDiff
    && state.preparedDetails === details
    && state.preparedPatch === details.patch
    && state.preparedDiffText === details.diff
  ) {
    return state.preparedDiff;
  }

  const cacheSource = details.patch && !details.diff
    ? (details.patch.length <= MAX_PARSED_DIFF_CACHE_CHARS ? `p\0${details.patch}` : undefined)
    : !details.patch && details.diff
      ? (details.diff.length <= MAX_PARSED_DIFF_CACHE_CHARS ? `d\0${details.diff}` : undefined)
      : undefined;

  let entry = cacheSource !== undefined ? parsedDiffCache.get(cacheSource) : undefined;
  if (entry !== undefined) {
    if (parsedDiffCache.size > 1) {
      parsedDiffCache.delete(cacheSource!);
      parsedDiffCache.set(cacheSource!, entry);
    }
  } else {
    const prepared = parseEditDiff(details);
    const { added, removed, pureAddition } = countDiffStats(prepared);
    entry = { lines: prepared, stats: { added, removed }, pureAddition };
    if (cacheSource !== undefined) {
      if (parsedDiffCache.size >= MAX_PARSED_DIFF_CACHE_ENTRIES) {
        const oldest = parsedDiffCache.keys().next().value;
        if (oldest !== undefined) parsedDiffCache.delete(oldest);
      }
      parsedDiffCache.set(cacheSource, entry);
    }
  }

  state.preparedDetails = details;
  state.preparedPatch = details.patch;
  state.preparedDiffText = details.diff;
  state.preparedDiff = entry.lines;
  state.preparedStats = entry.stats;
  state.preparedPureAddition = entry.pureAddition;
  return entry.lines;
}

function countDiffStats(lines: readonly DisplayDiffLine[]): { added: number; removed: number; pureAddition: boolean } {
  let added = 0;
  let removed = 0;
  let pureAddition = true;
  for (const line of lines) {
    if (line.kind === "added") added += 1;
    else if (line.kind === "removed") {
      removed += 1;
      pureAddition = false;
    } else if (line.kind !== "hunk") {
      pureAddition = false;
    }
  }
  return { added, removed, pureAddition };
}

function extractText(content: Array<{ type: string; text?: string }>): string {
  return content
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text ?? "")
    .join("\n");
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0] ?? "";
}

function getWriteMetrics(
  state: WriteState,
  content: string,
): WriteMetrics {
  let metrics = state.metrics;
  if (metrics?.content !== content) {
    metrics = {
      content,
      lineCount: countLines(content),
    };
    state.metrics = metrics;
  }
  return metrics;
}

function countLines(content: string): number {
  if (content.length === 0) return 0;

  let lineCount = 1;
  if (typeof content === "string") {
    for (let index = content.indexOf("\n"); index !== -1; index = content.indexOf("\n", index + 1)) {
      lineCount += 1;
    }
  } else {
    // Preserve the legacy malformed-argument behavior before host fallback.
    const legacy = content as string;
    for (let index = 0; index < legacy.length; index += 1) {
      if (legacy.charCodeAt(index) === 0x0a) lineCount += 1;
    }
  }
  return lineCount;
}
