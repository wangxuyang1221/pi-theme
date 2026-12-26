import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import { getCapabilities, getImageDimensions, imageFallback, truncateToWidth } from "@earendil-works/pi-tui";
import { detachPrefix } from "./text-prefix.js";
import { record, type ResultCapture } from "./codemode-data.js";
import type { CodemodeCall, ScriptStatus } from "./codemode-model.js";
import { extractResultText, resolveExploreCallStatus } from "./explore-output.js";
import { fitToWidth, normalizeWidth } from "./layout.js";
import { isNoColor } from "./no-color.js";
import { redactValueBounded, sanitizeDisplayText, sanitizeInlineText } from "./sanitize.js";
import { paintOverlayBackground } from "./tool-preview-lines.js";
import type { ToolStatus } from "./tool-status.js";

export type RemoteToolKind =
  | "mcp-call"
  | "mcp-list-resources"
  | "mcp-list-templates"
  | "mcp-read-resource"
  | "tool-search";

export type PreviewStatus = ToolStatus | "unknown" | "cancelled";
export type PreviewSurface = "transcript" | "tree" | "inspector";

export interface RemoteIdentity {
  readonly kind: RemoteToolKind;
  readonly rawName: string;
  readonly server?: string;
  readonly tool?: string;
  readonly label: string;
  /** True when `server`/`tool` came from authoritative `result.details` rather than regex parsing. */
  readonly authoritative: boolean;
}

export interface PreviewMediaItem {
  readonly mimeType: string;
  readonly fallbackText: string;
}

export interface ToolPreview {
  readonly kind: RemoteToolKind;
  readonly rawName: string;
  readonly label: string;
  readonly server?: string;
  readonly tool?: string;
  readonly authoritative: boolean;
  readonly args: Record<string, unknown>;
  readonly argumentSummary?: string;
  readonly argumentLines: readonly string[];
  readonly status: PreviewStatus;
  readonly durationMs?: number;
  readonly progress?: string;
  readonly summary?: string;
  readonly items: readonly string[];
  readonly bodyText: string;
  readonly prettyJsonLines?: readonly string[];
  readonly media: readonly PreviewMediaItem[];
  readonly fullOutputPath?: string;
  readonly notices: readonly string[];
  readonly availability: "complete" | "limited" | "missing";
}

export interface ScriptHeading {
  readonly status: ScriptStatus;
  readonly durationMs?: number;
  readonly totalCalls: number;
  readonly okCount: number;
  readonly runningCount: number;
  readonly errorCount: number;
  readonly cancelledCount: number;
  readonly unknownCount: number;
  readonly incomplete: boolean;
  readonly hasFailures: boolean;
  readonly totalCost?: number;
}

export interface InspectorFrame {
  readonly title: string;
  readonly status: ScriptStatus;
  readonly durationMs?: number;
  readonly tab: "Calls" | "Script" | "Output";
  readonly calls: readonly CodemodeCall[];
  readonly formatCallName: (call: CodemodeCall) => string;
  readonly selected: number;
  readonly scroll: number;
  readonly detail: readonly string[];
  readonly footer: readonly [string, string];
  readonly width: number;
  readonly height: number;
}

export interface ToolPaint {
  readonly theme: Theme;
  readonly noColor: boolean;
  fg(token: ThemeColor, text: string): string;
  bg(token: ThemeBg, text: string): string;
  bold(text: string): string;
}

export interface ToolPresentationSkin {
  /** Opaque cache discriminator supplied by the plugin; shared/ui never branches on plugin names. */
  readonly cacheId: string;
  /** Whether discovery tools use an indented sub-header (`• Explored\n  └ ...`) where results indent without an extra elbow. */
  readonly discoveryIndentsResult?: boolean;
  heading(
    model: ToolPreview,
    paint: ToolPaint,
    width: number,
    surface: PreviewSurface,
    standaloneCall?: boolean,
  ): string[];
  connector(
    kind: "first" | "middle" | "last" | "continuation",
    depth: number,
    paint: ToolPaint,
    surface: PreviewSurface,
    width: number,
  ): string;
  scriptHeading(model: ScriptHeading, paint: ToolPaint, width: number, standaloneCall?: boolean): string;
  scriptSummary(model: ScriptHeading, paint: ToolPaint, width: number): string;
  formatCodemodeCallLine(
    call: CodemodeCall,
    label: string,
    isLast: boolean,
    paint: ToolPaint,
    width: number,
    statusOverride?: PreviewStatus,
  ): string;
  formatCodemodeChildPrefix(depth: number, isLast: boolean, paint: ToolPaint): { first: string; cont: string };
  formatCodemodeNotice(kind: "error" | "warning" | "dim", text: string, paint: ToolPaint, width: number): string;
  formatCodemodeOutputHeader(paint: ToolPaint, width: number): { header: string; lineIndent: string };
  inspectorFrame(model: InspectorFrame, paint: ToolPaint): string[];
  themeFingerprint(theme: Theme, includesSyntax: boolean): string;
}

export interface NestedExtraRenderer {
  render(
    call: CodemodeCall,
    captured: ResultCapture | undefined,
    theme: Theme,
    width: number,
    expandKeys: string,
  ): string[];
  themeFingerprint(theme: Theme): string;
}

const MCP_NAME_RE = /^mcp__(.+?)__(.+)$/u;
const RESOURCE_TOOLS = new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);
const MCP_TIMEOUT_RE = /^MCP request timed out after \d+ms$/u;
const MCP_ABORT_RE = /^(?:MCP request aborted|Operation aborted)$/u;
const MCP_TRUNCATION_HEADER_RE = /^Warning: truncated output \(original token count: \d+\)\nTotal output lines: \d+\n\n/u;
const COULD_NOT_SAVE_RE = /\n\n\[Could not save the full output: ([^\n]+)\]$/u;
const MAX_JSON_PARSE_CHARS = 24 * 1024;
const MAX_PREVIEW_TEXT_CHARS = 24 * 1024;
const MAX_EXPANDED_ARG_LINES = 16;

export function createToolPaint(theme: Theme): ToolPaint {
  const noColor = isNoColor();
  return {
    theme,
    noColor,
    fg: (token, text) => (noColor ? text : theme.fg(token, text)),
    bg: (token, text) => (noColor ? text : theme.bg(token, text)),
    bold: (text) => (noColor ? text : theme.bold(text)),
  };
}

export function isRemoteTool(toolName: string): boolean {
  return toolName === "tool_search" || RESOURCE_TOOLS.has(toolName) || MCP_NAME_RE.test(toolName);
}

export function parseRemoteIdentity(toolName: string, details?: unknown): RemoteIdentity | undefined {
  if (toolName === "list_mcp_resources") {
    return { kind: "mcp-list-resources", rawName: toolName, label: "ListMcpResources", authoritative: true };
  }
  if (toolName === "list_mcp_resource_templates") {
    return { kind: "mcp-list-templates", rawName: toolName, label: "ListMcpTemplates", authoritative: true };
  }
  if (toolName === "read_mcp_resource") {
    return { kind: "mcp-read-resource", rawName: toolName, label: "ReadMcpResource", authoritative: true };
  }
  if (toolName === "tool_search") {
    return { kind: "tool-search", rawName: toolName, label: "ToolSearch", authoritative: true };
  }
  const match = MCP_NAME_RE.exec(toolName);
  if (!match) return undefined;
  const det = record(details);
  const detServer = typeof det?.server === "string" && det.server.trim() ? sanitizeInlineText(det.server, 128) : undefined;
  const detTool = typeof det?.tool === "string" && det.tool.trim() ? sanitizeInlineText(det.tool, 128) : undefined;
  const server = detServer ?? sanitizeInlineText(match[1]!, 128);
  const tool = detTool ?? sanitizeInlineText(match[2]!, 128);
  return {
    kind: "mcp-call",
    rawName: toolName,
    server,
    tool,
    label: `${server}/${tool}`,
    authoritative: Boolean(detServer && detTool),
  };
}

/** Tool search displays a count and at most three names. Never retain the complete provider list. */
export function loadedToolSummary(details: unknown): string | undefined {
  const loaded = record(details)?.loaded;
  if (!Array.isArray(loaded)) return undefined;
  if (!loaded.length) return "No matching tools found";
  const names = loaded.slice(0, 3).map(entry => {
    const name = sanitizeInlineText(String(entry), 128);
    const match = MCP_NAME_RE.exec(name);
    return match ? `${match[1]}/${match[2]}` : name;
  });
  const more = loaded.length > 3 ? ` (+${loaded.length - 3})` : "";
  return `Loaded ${loaded.length} ${loaded.length === 1 ? "tool" : "tools"} · ${names.join(", ")}${more}`;
}

export function formatRemoteDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const totalSec = Math.floor(seconds);
  const minutes = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (minutes < 60) return `${minutes}m ${remSec}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remSec}s`;
}

export function formatModelCost(cost: number | undefined): string {
  if (cost === undefined || !Number.isFinite(cost) || cost <= 0) return "";
  return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

export const SCRIPT_STATUS_LABELS: Record<ScriptStatus, string> = {
  pending: "Preparing",
  running: "Running",
  completed: "Script completed",
  failed: "Script failed",
  interrupted: "Interrupted",
  timed_out: "Timed out",
  unknown: "Status unavailable",
};

export function previewStatusToToolStatus(status: PreviewStatus): ToolStatus {
  if (status === "pending") return "pending";
  if (status === "running") return "running";
  if (status === "completed") return "completed";
  if (status === "timed_out") return "timed_out";
  if (status === "interrupted" || status === "cancelled" || status === "unknown") return "interrupted";
  return "failed";
}

export function scriptParentToolStatus(model: ScriptHeading): ToolStatus {
  if (model.status === "pending") return "pending";
  if (model.status === "running") return "running";
  if (model.status === "completed") return model.hasFailures ? "interrupted" : "completed";
  if (model.status === "timed_out") return "timed_out";
  if (model.status === "interrupted" || model.status === "unknown") return "interrupted";
  return "failed";
}

export function formatMcpActionVerb(status: PreviewStatus): string {
  switch (status) {
    case "pending": return "Preparing";
    case "running": return "Calling";
    case "completed": return "Called";
    case "timed_out": return "Timed out";
    case "interrupted": return "Interrupted";
    case "cancelled": return "Cancelled";
    case "unknown": return "Status unavailable";
    default: return "Failed";
  }
}

export function formatScriptSummaryCounts(model: ScriptHeading, completedWord = "completed"): string {
  const parts = [`${model.totalCalls}${model.incomplete ? "+" : ""} ${model.totalCalls === 1 ? "call" : "calls"}`];
  if (model.okCount > 0) parts.push(`${model.okCount} ${completedWord}`);
  if (model.runningCount > 0) parts.push(`${model.runningCount} running`);
  if (model.errorCount > 0) parts.push(`${model.errorCount} failed`);
  if (model.cancelledCount > 0) parts.push(`${model.cancelledCount} cancelled`);
  if (model.unknownCount > 0) parts.push(`${model.unknownCount} unknown`);
  if (model.totalCost) parts.push(formatModelCost(model.totalCost));
  return parts.join(" · ");
}

export interface FramedInspectorStyle {
  readonly titleLine: string;
  readonly selectedGlyph: string;
  readonly borderToken: ThemeColor;
  readonly corners: readonly [string, string, string, string];
  readonly bgAnsi: string;
}

export function renderFramedInspector(
  model: InspectorFrame,
  paint: ToolPaint,
  style: FramedInspectorStyle,
): string[] {
  const { width, height, tab, calls, formatCallName, selected, scroll, detail, footer } = model;
  const safeWidth = normalizeWidth(width);
  const safeHeight = Math.max(4, height);
  if (safeWidth === 0) return [];

  const tabsLine = (["Calls", "Script", "Output"] as const)
    .map((t) => (t === tab ? paint.bold(paint.fg("accent", `[${t}]`)) : paint.fg("muted", t)))
    .join("  ");

  const borderless = safeWidth < 24;
  const inner = borderless ? safeWidth : Math.max(1, safeWidth - 4);
  const bodyHeight = Math.max(1, safeHeight - 4);
  const hasNarrowHeader = tab === "Calls" && inner < 90 && calls.length > 0;
  const detailHeight = Math.max(1, bodyHeight - (hasNarrowHeader ? 1 : 0));
  const offset = Math.min(scroll, Math.max(0, detail.length - detailHeight));
  const bodySlice = detail.slice(offset, offset + detailHeight);
  const content: string[] = [style.titleLine, tabsLine];

  if (tab === "Calls" && inner >= 90) {
    const leftW = Math.floor(inner * 0.4);
    const start = Math.max(0, selected - bodyHeight + 1);
    const count = Math.max(bodySlice.length, Math.min(bodyHeight, calls.length - start));
    for (let i = 0; i < count; i++) {
      const call = calls[start + i];
      const isSel = start + i === selected;
      const leftRaw = call
        ? `${isSel ? paint.fg("accent", style.selectedGlyph) : " "} ${formatCallName(call)} · ${call.status}`
        : "";
      const leftFit = fitToWidth(leftRaw, leftW, { ellipsis: "…", pad: true });
      content.push(`${leftFit}${paint.fg("borderMuted", " │ ")}${bodySlice[i] ?? ""}`);
    }
  } else if (hasNarrowHeader) {
    const call = calls[selected];
    const header = call ? `${selected + 1}/${calls.length} ${style.selectedGlyph} ${formatCallName(call)} · ${call.status}` : "";
    if (header) content.push(paint.fg("accent", header));
    content.push(...bodySlice);
  } else {
    content.push(...bodySlice);
  }

  content.push(paint.fg("dim", footer[0]), paint.fg("dim", footer[1]));

  if (borderless) {
    return content.slice(0, safeHeight).map((line) => paintOverlayBackground(line, safeWidth, style.bgAnsi));
  }

  const [tl, tr, bl, br] = style.corners;
  const top = paint.fg(style.borderToken, `${tl}${"─".repeat(Math.max(0, safeWidth - 2))}${tr}`);
  const bottom = paint.fg(style.borderToken, `${bl}${"─".repeat(Math.max(0, safeWidth - 2))}${br}`);
  const middle = content.slice(0, safeHeight).map((line) => {
    const fittedInner = fitToWidth(line, inner, { ellipsis: "…", pad: true });
    const framed = `${paint.fg(style.borderToken, "│")} ${fittedInner} ${paint.fg(style.borderToken, "│")}`;
    return paintOverlayBackground(framed, safeWidth, style.bgAnsi);
  });
  return [top, ...middle, bottom].map((l) => truncateToWidth(l, safeWidth));
}

export function formatRemoteStatusWord(status: PreviewStatus): string {
  switch (status) {
    case "pending": return "Pending";
    case "running": return "Running";
    case "completed": return "Completed";
    case "interrupted": return "Interrupted";
    case "timed_out": return "Timed out";
    case "cancelled": return "Cancelled";
    case "unknown": return "Status unavailable";
    default: return "Failed";
  }
}

function formatCompactArgsFromSafe(safe: Record<string, unknown> | undefined, maxLen = 72): string | undefined {
  if (!safe) return undefined;
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(safe)) {
    if (v === undefined) continue;
    const formatted = typeof v === "string" ? JSON.stringify(sanitizeInlineText(v, 96)) : JSON.stringify(v);
    pairs.push(`${k}=${formatted ?? String(v)}`);
    if (pairs.length >= 8) break;
  }
  if (pairs.length === 0) return undefined;
  const joined = pairs.join(", ");
  return joined.length <= maxLen ? joined : `${joined.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatExpandedArgsFromSafe(safe: Record<string, unknown> | undefined, complete: boolean): string[] {
  if (!safe || Object.keys(safe).length === 0) return [];
  const lines = JSON.stringify(safe, null, 2).split("\n");
  if (lines.length <= MAX_EXPANDED_ARG_LINES) {
    if (!complete) lines.push("… (arguments truncated)");
    return lines;
  }
  return [...lines.slice(0, MAX_EXPANDED_ARG_LINES), `… +${lines.length - MAX_EXPANDED_ARG_LINES} more arg lines`];
}

export function formatCompactRemoteArgs(args: Record<string, unknown> | undefined, maxLen = 72): string | undefined {
  if (!args) return undefined;
  const { value } = redactValueBounded(args, 2048);
  return formatCompactArgsFromSafe(record(value), maxLen);
}

export function formatExpandedRemoteArgs(args: Record<string, unknown> | undefined): string[] {
  if (!args) return [];
  const { value, complete } = redactValueBounded(args, 4096);
  return formatExpandedArgsFromSafe(record(value), complete);
}

/**
 * Classify host-thrown timeout/abort diagnostics only when `isError` is true and the
 * payload matches Pi's single-text-block, empty-details exception shape.
 */
export function classifyRemoteFailureStatus(
  content: readonly { type: string; text?: string }[] | undefined,
  details: unknown,
  isError: boolean,
): ToolStatus {
  if (!isError) return "completed";
  const hasDetails = details !== undefined && details !== null && Object.keys(record(details) ?? {}).length > 0;
  if (!hasDetails && content?.length === 1 && content[0]?.type === "text" && typeof content[0].text === "string") {
    const text = content[0].text.trim();
    if (MCP_TIMEOUT_RE.test(text)) return "timed_out";
    if (MCP_ABORT_RE.test(text)) return "interrupted";
  }
  return "failed";
}

/**
 * Resolve a codemode nested call's display status consistently across collapsed and expanded
 * views, delegating remote tool errors to `classifyRemoteFailureStatus`.
 */
export function resolveCodemodeCallPreviewStatus(
  call: Pick<CodemodeCall, "name" | "status" | "error">,
  details?: unknown,
): PreviewStatus {
  if (call.status === "ok") return "completed";
  if (call.status === "running") return "running";
  if (call.status === "cancelled") return "cancelled";
  if (call.status === "unknown") return "unknown";
  if (isRemoteTool(call.name) && call.error) {
    return classifyRemoteFailureStatus([{ type: "text", text: call.error }], details, true);
  }
  return "failed";
}

interface ContentBlockLike {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface PrepareRemotePreviewInput {
  readonly toolName: string;
  readonly args?: unknown;
  readonly result?: { readonly content?: readonly ContentBlockLike[]; readonly details?: unknown };
  readonly isPartial: boolean;
  readonly isError: boolean;
  readonly executionStarted: boolean;
  readonly durationMs?: number;
  readonly showImages?: boolean;
  readonly statusOverride?: PreviewStatus;
  readonly availability?: "complete" | "limited" | "missing";
}

function extractMediaItems(
  content: readonly ContentBlockLike[] | undefined,
  needFallback: boolean,
): PreviewMediaItem[] {
  if (!content?.length) return [];
  const items: PreviewMediaItem[] = [];
  for (const block of content) {
    if (block.type !== "image") continue;
    const mimeType = sanitizeInlineText(block.mimeType ?? "image/unknown", 64) || "image/unknown";
    let fallbackText = `[Image: ${mimeType}]`;
    if (needFallback) {
      const dims = block.data && block.mimeType
        ? (getImageDimensions(block.data, block.mimeType) ?? undefined)
        : undefined;
      fallbackText = imageFallback(mimeType, dims);
    }
    items.push({ mimeType, fallbackText });
  }
  return items;
}

export function prepareRemotePreview(input: PrepareRemotePreviewInput): ToolPreview {
  const identity = parseRemoteIdentity(input.toolName, input.result?.details) ?? {
    kind: "mcp-call" as const,
    rawName: input.toolName,
    label: sanitizeInlineText(input.toolName, 128),
    authoritative: false,
  };
  const rawArgs = record(input.args) ?? {};
  // Redact once so headings (e.g. read_mcp_resource URI) and expanded args never expose raw secrets.
  const redactedArgsSnap = redactValueBounded(rawArgs, 4096);
  const safeArgs = record(redactedArgsSnap.value) ?? {};
  const argumentSummary = formatCompactArgsFromSafe(safeArgs);
  const argumentLines = formatExpandedArgsFromSafe(safeArgs, redactedArgsSnap.complete);

  let status: PreviewStatus;
  if (input.statusOverride) {
    status = input.statusOverride;
  } else if (!input.isPartial) {
    status = classifyRemoteFailureStatus(input.result?.content, input.result?.details, input.isError);
  } else {
    status = resolveExploreCallStatus(
      {
        isPartial: input.isPartial,
        isError: input.isError,
        executionStarted: input.executionStarted,
      },
      { distinguishPending: true },
    );
  }

  const caps = getCapabilities();
  const inlineImagesActive = Boolean(caps.images && input.showImages);
  const media = extractMediaItems(input.result?.content, !inlineImagesActive);
  const rawText = extractResultText(input.result?.content);

  if (input.isPartial) {
    const progress = rawText.trim() ? sanitizeInlineText(rawText, 256) : undefined;
    return {
      kind: identity.kind,
      rawName: identity.rawName,
      label: identity.label,
      server: identity.server,
      tool: identity.tool,
      authoritative: identity.authoritative,
      args: safeArgs,
      argumentSummary,
      argumentLines,
      status,
      durationMs: undefined,
      progress,
      items: [],
      bodyText: "",
      media,
      notices: [],
      availability: input.availability ?? "complete",
    };
  }

  const det = record(input.result?.details);
  const rawFullOutputPath = typeof det?.fullOutputPath === "string" && det.fullOutputPath.trim()
    ? det.fullOutputPath
    : undefined;
  const fullOutputPath = rawFullOutputPath ? sanitizeInlineText(rawFullOutputPath, 1024) : undefined;
  const notices: string[] = [];

  let body = rawText.replace(/\r\n/gu, "\n");
  if (rawFullOutputPath) {
    const expectedTail = `\n\n[Full output: ${rawFullOutputPath} (read it with offset/limit)]`;
    if (body.endsWith(expectedTail)) {
      body = body.slice(0, -expectedTail.length);
      body = body.replace(MCP_TRUNCATION_HEADER_RE, "");
    }
  } else {
    const saveFail = COULD_NOT_SAVE_RE.exec(body);
    if (saveFail) {
      body = body.slice(0, -saveFail[0].length);
      body = body.replace(MCP_TRUNCATION_HEADER_RE, "");
      notices.push(`Truncated capture · Could not save the full output: ${sanitizeInlineText(saveFail[1]!, 256)}`);
    }
  }

  let availability = input.availability ?? "complete";
  if (body.length > MAX_PREVIEW_TEXT_CHARS) {
    body = detachPrefix(body, MAX_PREVIEW_TEXT_CHARS);
    availability = "limited";
  }

  // Parse bounded complete JSON BEFORE text-level redaction so field keys (including `token`
  // and `api_key`) are redacted structurally into valid JSON shared by collapsed & expanded views.
  let parsedJson: unknown;
  let parsedJsonAttempted = false;
  let prettyJsonLines: string[] | undefined;
  let sanitizedBody: string | undefined;
  const trimmedRaw = body.trim();
  if (
    availability === "complete"
    && trimmedRaw.length > 0
    && trimmedRaw.length <= MAX_JSON_PARSE_CHARS
    && (trimmedRaw.startsWith("{") || trimmedRaw.startsWith("["))
  ) {
    parsedJsonAttempted = true;
    try {
      parsedJson = JSON.parse(trimmedRaw);
      const redactedJson = redactValueBounded(parsedJson, MAX_PREVIEW_TEXT_CHARS, { maxDepth: 12, maxNodes: 2048 });
      if (!redactedJson.complete) {
        availability = "limited";
      }
      if (redactedJson.value !== undefined) {
        prettyJsonLines = JSON.stringify(redactedJson.value, null, 2).split("\n");
        sanitizedBody = JSON.stringify(redactedJson.value);
      }
    } catch {
      parsedJson = undefined;
    }
  }
  sanitizedBody ??= sanitizeDisplayText(body, MAX_PREVIEW_TEXT_CHARS);

  if (status === "failed" || status === "interrupted" || status === "timed_out") {
    return {
      kind: identity.kind,
      rawName: identity.rawName,
      label: identity.label,
      server: identity.server,
      tool: identity.tool,
      authoritative: identity.authoritative,
      args: safeArgs,
      argumentSummary,
      argumentLines,
      status,
      durationMs: input.durationMs,
      items: [],
      bodyText: sanitizedBody,
      media,
      fullOutputPath,
      notices,
      availability,
    };
  }

  if (identity.kind === "tool-search") {
    const summary = loadedToolSummary(det);
    if (summary) {
      const items = sanitizedBody
        .split("\n")
        .slice(1)
        .map((line) => line.trim())
        .filter(Boolean);
      return {
        kind: identity.kind,
        rawName: identity.rawName,
        label: identity.label,
        server: identity.server,
        tool: identity.tool,
        authoritative: identity.authoritative,
        args: safeArgs,
        argumentSummary,
        argumentLines,
        status,
        durationMs: input.durationMs,
        summary,
        items,
        bodyText: sanitizedBody,
        media,
        fullOutputPath,
        notices,
        availability,
      };
    }
  }

  if ((identity.kind === "mcp-list-resources" || identity.kind === "mcp-list-templates") && !rawFullOutputPath) {
    if (trimmedRaw.length > 0 && trimmedRaw.length <= MAX_JSON_PARSE_CHARS && trimmedRaw.startsWith("{")) {
      let listingObj = parsedJson;
      if (!parsedJsonAttempted) {
        try {
          listingObj = JSON.parse(trimmedRaw);
        } catch {
          listingObj = undefined;
        }
      }
      const parsed = record(listingObj) as {
        resources?: Array<{ server?: string; uri?: string; name?: string; mimeType?: string }>;
        resourceTemplates?: Array<{ server?: string; uriTemplate?: string; name?: string; mimeType?: string }>;
        nextCursor?: string;
        errors?: Array<{ server?: string; error?: string }>;
      } | undefined;
      const list = parsed ? (identity.kind === "mcp-list-resources" ? parsed.resources : parsed.resourceTemplates) : undefined;
      if (parsed && Array.isArray(list)) {
        const noun = identity.kind === "mcp-list-resources"
          ? (list.length === 1 ? "resource" : "resources")
          : (list.length === 1 ? "template" : "templates");
        const parts = [`${list.length} ${noun}`];
        if (typeof parsed.nextCursor === "string" && parsed.nextCursor.length > 0) {
          parts.push("More available");
        }
        if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
          const count = parsed.errors.length;
          notices.push(`${count} ${count === 1 ? "server" : "servers"} could not be listed`);
        }
        const items = list.slice(0, 200).map((entry) => {
          const item = entry as { server?: string; uri?: string; uriTemplate?: string; name?: string; mimeType?: string };
          const srv = typeof item.server === "string" && item.server ? `${sanitizeInlineText(item.server, 64)} · ` : "";
          const uri = sanitizeInlineText(
            String(item.uri ?? item.uriTemplate ?? "(unknown)"),
            256,
          );
          const meta = [item.name, item.mimeType]
            .filter((v): v is string => typeof v === "string" && v.length > 0)
            .map((v) => sanitizeInlineText(v, 96))
            .join(" · ");
          return `${srv}${uri}${meta ? ` (${meta})` : ""}`;
        });
        return {
          kind: identity.kind,
          rawName: identity.rawName,
          label: identity.label,
          server: identity.server,
          tool: identity.tool,
          authoritative: identity.authoritative,
          args: safeArgs,
          argumentSummary,
          argumentLines,
          status,
          durationMs: input.durationMs,
          summary: parts.join(" · "),
          items,
          bodyText: sanitizedBody,
          media,
          fullOutputPath,
          notices,
          availability,
        };
      }
    }
  }

  return {
    kind: identity.kind,
    rawName: identity.rawName,
    label: identity.label,
    server: identity.server,
    tool: identity.tool,
    authoritative: identity.authoritative,
    args: safeArgs,
    argumentSummary,
    argumentLines,
    status,
    durationMs: input.durationMs,
    items: [],
    bodyText: sanitizedBody,
    prettyJsonLines,
    media,
    fullOutputPath,
    notices,
    availability,
  };
}
