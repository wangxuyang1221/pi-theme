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
import { getEditSyntaxFingerprint, paletteKey } from "./syntax-palette.js";
import { isNoColor } from "./tool-preview-lines.js";
import { hostKeybindingHints, type HostKeybindingHints } from "./keybinding-hints.js";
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
  rawPath?: string;
  resolvedPath?: string;
  settledTitle?: string;
  callComponent?: ResponsiveLinesComponent;
  preparedPatch?: string;
  preparedText?: string;
  preparedDiff?: DisplayDiffLine[];
  preparedStats?: { added: number; removed: number };
}

interface BashState extends BashGroupRowState {
  callComponent?: ResponsiveLinesComponent;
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
  const readSnapshot = (event: unknown, ctx: ExtensionContext) => (
    services.readContextMessages ? [...services.readContextMessages(event, ctx)] : undefined
  );
  const rebuildGroups = (event: unknown, ctx: ExtensionContext) => {
    resetRendering();
    const messages = ctx?.mode === "tui" ? readSnapshot(event, ctx) : undefined;
    bashGroups.reset(ctx, false, messages);
    readGroups.reset(ctx, false, messages);
  };
  let firstSessionStart = true;
  let lastMessageContent: unknown[] | undefined;
  let lastContentLength = -1;
  const isSafeNonToolDelta = (event: { message: { role: string; content?: unknown }; assistantMessageEvent?: { type?: string; contentIndex?: number } }): boolean => {
    const sub = event.assistantMessageEvent;
    if (!sub || event.message.role !== "assistant" || !Array.isArray(event.message.content)) return false;
    if (
      sub.type !== "text_start"
      && sub.type !== "text_delta"
      && sub.type !== "text_end"
      && sub.type !== "thinking_start"
      && sub.type !== "thinking_delta"
      && sub.type !== "thinking_end"
    ) {
      return false;
    }
    if (event.message.content !== lastMessageContent || event.message.content.length !== lastContentLength) return false;
    const index = sub.contentIndex;
    if (typeof index !== "number") return false;
    const block = event.message.content[index] as { type?: unknown } | undefined;
    return block !== undefined && block.type !== "toolCall";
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
      if (isSafeNonToolDelta(event)) return;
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
      return updateComponent(context.lastComponent, () => []);
    },
  };
  pi.registerTool(readTool);

  const isBuiltinEdit = factories.edit === createEditToolDefinition;
  const baseEdit = getEditDefinition(process.cwd());
  const editTool: typeof baseEdit = {
    ...baseEdit,
    renderShell: "self",
    execute(toolCallId, params, signal, onUpdate, ctx) {
      return getEditDefinition(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
    },
    renderCall(args, theme, context) {
      const state = context.state as unknown as EditState;
      const rawPath = typeof args.path === "string" ? args.path : "";
      const path = formatToolPath(rawPath, context.cwd);
      const outputPad = normalizeOutputPad(context.outputPad);
      if (state.path !== path || state.rawPath !== rawPath) {
        state.path = path;
        state.rawPath = rawPath;
        state.resolvedPath = undefined;
        state.settledTitle = undefined;
      }
      const component = getResponsiveComponent(context.lastComponent ?? state.callComponent);
      state.callComponent = component;
      component.setRenderer(
        (width) => {
          const pad = resolveOutputPad(width, outputPad);
          const innerWidth = width - pad * 2;
          return padOutputLines([layout.editHeading(state, state.resolvedPath ?? path, theme, innerWidth, context.executionStarted)], width, pad);
        },
        { linesAlreadyFit: true },
      );
      return component;
    },
    renderResult(result, options, theme, context) {
      const state = context.state as unknown as EditState;
      const rawPath = typeof context.args?.path === "string" ? context.args.path : (state.rawPath ?? "");
      const path = state.path ?? formatToolPath(rawPath, context.cwd);
      return renderMutationResult(layout, state, result, result.details, options, path, "Edited", "edit",
        theme, context, renderCache, formatExpandKeys(services, context), isBuiltinEdit ? { rawPath, cwd: context.cwd } : undefined);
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
      state.callComponent = updateComponent(context.lastComponent, (width) => {
        const pad = resolveOutputPad(width, outputPad);
        const innerWidth = width - pad * 2;
        return padOutputLines([layout.writeHeading(state, path, theme, innerWidth, context.executionStarted)], width, pad);
      });
      return state.callComponent;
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
      state.callComponent = component;
      const member = bashGroups.bind(context as unknown as Parameters<BashGroups["bind"]>[0]);
      bashGroups.updateCall(member, context, component);
      const outputPad = normalizeOutputPad(context.outputPad);
      component.setRenderer((width) => {
        if (member.group.members[0] !== member) return [];
        const pad = resolveOutputPad(width, outputPad);
        return padOutputLines(
          layout.bash(member.group, context.expanded, theme, width - pad * 2, formatExpandKeys(services, context)),
          width,
          pad,
        );
      }, { linesAlreadyFit: true });
      return component;
    },
    renderResult(result, options, theme, context) {
      const member = bashGroups.bind(context as unknown as Parameters<BashGroups["bind"]>[0]);
      bashGroups.updateResult(member, result);
      return updateComponent(context.lastComponent, () => []);
    },
  };
  pi.registerTool(bashTool);
  return new Map<string, ToolRenderers>([["read", readTool as unknown as ToolRenderers], ["edit", editTool as unknown as ToolRenderers], ["write", writeTool as unknown as ToolRenderers], ["bash", bashTool as unknown as ToolRenderers]]);
}

export function parseDisplayDiff(diff: string): DisplayDiffLine[] {
  const rawLines = diff.split("\n").map(sanitizeDiffSource);
  if (rawLines.at(-1) === "") rawLines.pop();

  return rawLines.map((line) => {
    const marker = line[0];
    const kind: DisplayDiffLine["kind"] = marker === "+"
      ? "added"
      : marker === "-"
        ? "removed"
        : "context";
    const body = marker === "+" || marker === "-" || marker === " "
      ? line.slice(1)
      : line;
    const match = body.match(/^\s*(\d+)(?:\s(.*))?$/u);
    if (!match && kind === "context" && body.trim() === "...") {
      return { kind: "hunk", lineNumber: undefined, text: "⋮" };
    }

    return {
      kind,
      lineNumber: match ? Number.parseInt(match[1] ?? "", 10) : undefined,
      text: match ? (match[2] ?? "") : body.trimStart(),
    };
  });
}

export function parseUnifiedPatch(patch: string): DisplayDiffLine[] {
  const parsed: DisplayDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let hunkCount = 0;
  let inHunk = false;

  for (const line of patch.split("\n")) {
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u);
    if (hunk) {
      if (hunkCount > 0) {
        parsed.push({ kind: "hunk", lineNumber: undefined, text: "⋮" });
      }
      oldLine = Number.parseInt(hunk[1] ?? "0", 10);
      newLine = Number.parseInt(hunk[2] ?? "0", 10);
      hunkCount += 1;
      inHunk = true;
      continue;
    }
    if (!inHunk || line.startsWith("\\ No newline at end of file")) continue;

    const marker = line[0];
    const text = sanitizeDiffSource(line.slice(1));
    if (marker === "-") {
      parsed.push({ kind: "removed", lineNumber: oldLine, text });
      oldLine += 1;
    } else if (marker === "+") {
      parsed.push({ kind: "added", lineNumber: newLine, text });
      newLine += 1;
    } else if (marker === " ") {
      parsed.push({ kind: "context", lineNumber: newLine, text });
      oldLine += 1;
      newLine += 1;
    }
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
  let lineNumberWidth = 1;
  for (const line of lines) {
    if (line.lineNumber === undefined) continue;
    lineNumberWidth = Math.max(lineNumberWidth, String(line.lineNumber).length);
  }
  return lineNumberWidth;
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

function updateComponent(
  previous: Component | undefined,
  renderer: (width: number) => string[],
): ResponsiveLinesComponent {
  const component = getResponsiveComponent(previous);
  component.setRenderer(
    renderer,
    { linesAlreadyFit: true },
  );
  return component;
}

const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;
const PATCH_PATH_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/u;
const PATCH_HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

function normalizePathSpellingForComparison(path: string): string {
  let decoded = path;
  if (decoded.startsWith("file://")) {
    try {
      const url = new URL(decoded);
      decoded = `${url.origin}${url.pathname.split("/").map((seg) => decodeURIComponent(seg)).join("/")}`;
    } catch {
      // Keep raw string when URL parsing fails.
    }
  }
  return decoded
    .normalize("NFC")
    .replace(UNICODE_SPACES_RE, " ")
    .replace(/\u2019/gu, "'");
}

/**
 * Extract the host-resolved file path from a built-in single-file unified edit patch.
 * Validates identical `---`/`+++` headers, clean path text, strict single-file hunk framing,
 * and spelling equivalence with the requested path; returns undefined on any ambiguity.
 */
export function extractTrustedEditPatchPath(
  patch: string,
  requestPath: string,
  cwd: string,
): string | undefined {
  if (!patch || !requestPath) return undefined;
  const lines = patch.replace(/\r\n/gu, "\n").split("\n");
  if (lines.length < 3) return undefined;
  const oldHeader = lines[0]!;
  const newHeader = lines[1]!;
  if (!oldHeader.startsWith("--- ") || !newHeader.startsWith("+++ ")) return undefined;
  const oldPath = oldHeader.slice(4);
  const newPath = newHeader.slice(4);
  if (!oldPath || oldPath !== newPath || oldPath === "/dev/null" || PATCH_PATH_CONTROL_RE.test(oldPath)) {
    return undefined;
  }

  let hunkCount = 0;
  let remOld = 0;
  let remNew = 0;
  const lastIndex = lines.length - 1;
  for (let i = 2; i < lines.length; i++) {
    const line = lines[i]!;
    if (hunkCount > 0 && line.startsWith("\\ No newline at end of file")) continue;
    if (remOld === 0 && remNew === 0) {
      if (i === lastIndex && line === "") continue;
      const match = PATCH_HUNK_HEADER_RE.exec(line);
      if (!match) return undefined;
      remOld = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
      remNew = match[4] === undefined ? 1 : Number.parseInt(match[4], 10);
      hunkCount += 1;
      continue;
    }
    const marker = line[0];
    if (marker === " ") {
      remOld -= 1;
      remNew -= 1;
    } else if (marker === "-") {
      remOld -= 1;
    } else if (marker === "+") {
      remNew -= 1;
    } else {
      return undefined;
    }
    if (remOld < 0 || remNew < 0) return undefined;
  }
  if (hunkCount === 0 || remOld !== 0 || remNew !== 0) return undefined;

  if (normalizePathSpellingForComparison(oldPath) !== normalizePathSpellingForComparison(requestPath)) {
    return undefined;
  }
  return formatToolPath(oldPath, cwd);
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
  builtinEditTarget?: { readonly rawPath: string; readonly cwd: string },
): ResponsiveLinesComponent {
  const outputPad = normalizeOutputPad(context.outputPad);
  const updateHeading = (status?: ToolStatus, title?: string, resolvedPath?: string) => {
    if (state.settledStatus !== status || state.settledTitle !== title || state.resolvedPath !== resolvedPath) {
      state.settledStatus = status;
      state.settledTitle = title;
      state.resolvedPath = resolvedPath;
      state.callComponent?.invalidate();
    }
  };
  if (options.isPartial) {
    updateHeading();
    return updateComponent(context.lastComponent, () => []);
  }
  const failure = tool === "write" ? "Write failed" : "Edit failed";
  const error = context.isError ? getMutationFailure(result.content, failure) : undefined;
  state.failureStatus = error?.status;
  if (error !== undefined) {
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
  const resolvedPath = builtinEditTarget && typeof details?.patch === "string"
    ? extractTrustedEditPatchPath(details.patch, builtinEditTarget.rawPath, builtinEditTarget.cwd)
    : undefined;
  const displayPath = resolvedPath ?? path;
  updateHeading("completed", layout.successTitle?.(action, displayPath, theme, diff ? state.preparedStats : undefined), resolvedPath);
  if (tool === "write" && !diff) {
    return updateComponent(context.lastComponent, (width) => {
      const pad = resolveOutputPad(width, outputPad);
      const inner = width - pad * 2;
      return padOutputLines([layout.notice("Diff unavailable", "dim", theme, inner)], width, pad);
    });
  }
  return updateComponent(context.lastComponent, (width) => {
    const pad = resolveOutputPad(width, outputPad);
    return padOutputLines(
      getEditResultLayout(layout, state, diff, options.expanded, displayPath, theme, width - pad * 2, expandKeys, tool),
      width,
      pad,
    );
  });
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
  const palette = paletteKey(theme);
  if (palette) return palette + (isNoColor() ? "-plain" : "");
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
  diffLines: DisplayDiffLine[] | undefined,
  expanded: boolean,
  path: string,
  theme: Theme,
  width: number,
  expandKeys: string,
  tool: MutationTool,
): string[] {
  if (!diffLines) return [layout.applied(theme, width)];
  const cache = state.cache!;
  const syntaxFingerprint = getEditSyntaxFingerprint(theme);
  const key = ["edit-layout", cache.identity(diffLines), width, expanded,
    path, tool, theme.name, theme.appearance, getEditResultThemeFingerprint(theme), syntaxFingerprint, expandKeys].join("\0");
  return cache.lines(key, () => renderEditResult(layout, diffLines, state.preparedStats!, expanded, path, theme, width, cache, syntaxFingerprint, expandKeys, tool));
}

function renderEditResult(
  layout: ToolLayout,
  diffLines: readonly DisplayDiffLine[],
  stats: DiffStats,
  expanded: boolean,
  path: string,
  theme: Theme,
  width: number,
  cache: RenderCacheScope,
  syntaxFingerprint: string,
  expandKeys: string,
  tool: MutationTool,
): string[] {
  const pureAddition = diffLines.every(line => line.kind === "added" || line.kind === "hunk");
  const collapsedLimit = layout.collapsedLines(tool, pureAddition);
  const maximum = expanded ? diffLines.length : collapsedLimit;
  const visible = expanded ? diffLines : diffLines.slice(0, maximum);
  const language = getLanguageFromPath(path);
  // Duplicate lines are common in generated patches. Limit deduplication to this pass.
  const byText = new Map<string, string>();
  const highlighted = cache.prefix(["edit-syntax", cache.identity(diffLines), path, syntaxFingerprint].join("\0"), visible.length, (index) => {
    const line = visible[index]!;
    if (!language || line.kind === "hunk") return line.text;
    const cached = byText.get(line.text);
    if (cached !== undefined) return cached;
    const result = highlightDiffLine(line.text, language);
    byText.set(line.text, result);
    return result;
  });

  return layout.diff({
    tool, path, visible, allLines: diffLines, collapsedLimit, highlighted, stats, pureAddition, expanded,
    theme, width, expandKeys,
  });
}

function formatExpandKeys(services: ToolRenderServices, context: object): string {
  return hostKeybindingHints(context as Partial<HostKeybindingHints>, services.getKeybindings?.()).keyText("app.tools.expand");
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
): DisplayDiffLine[] {
  if (state.preparedDiff && state.preparedPatch === details.patch && state.preparedText === details.diff) {
    return state.preparedDiff;
  }
  const prepared = parseEditDiff(details);
  state.preparedPatch = details.patch;
  state.preparedText = details.diff;
  state.preparedDiff = prepared;
  state.preparedStats = countDiffStats(prepared);
  return prepared;
}

function countDiffStats(lines: readonly DisplayDiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "added") added += 1;
    if (line.kind === "removed") removed += 1;
  }
  return { added, removed };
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
