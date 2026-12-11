import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import type { CodemodeCall, ScriptStatus } from "../../../shared/ui/codemode-model.js";
import { duration, statusColor } from "../../../shared/ui/codemode-view.js";
import {
  cleanInlineText,
  cleanTerminalText,
  extractResultText,
  parseExploreOutput,
  type ExploreToolKind,
} from "../../../shared/ui/explore-output.js";
import { fitToWidth, normalizeWidth, paintForeground } from "../../../shared/ui/layout.js";
import {
  createToolPaint,
  formatModelCost,
  formatRemoteDuration,
  formatRemoteStatusWord,
  resolveCodemodeCallPreviewStatus,
  type InspectorFrame,
  type NestedExtraRenderer,
  type PreviewStatus,
  type PreviewSurface,
  type ScriptHeading,
  type ToolPaint,
  type ToolPresentationSkin,
  type ToolPreview,
} from "../../../shared/ui/mcp-tool-preview.js";
import { getEditSyntaxFingerprint } from "../../../shared/ui/syntax-palette.js";
import { getToolThemeFingerprint } from "../../../shared/ui/theme-fingerprint.js";
import { isNoColor, paintOverlayBackground } from "../../../shared/ui/tool-preview-lines.js";
import type { ToolStatus } from "../../../shared/ui/tool-status.js";
import { codexToolMarker, colorModeOf, composerSurfaceBgAnsi } from "./codex-palette.js";

const ELLIPSIS_OPTIONS = { ellipsis: "…" } as const;
const ELLIPSIS_DOTS_OPTIONS = { ellipsis: "..." } as const;
const ELLIPSIS_PAD_OPTIONS = { ellipsis: "…", pad: true } as const;

const SCRIPT_LABELS: Record<ScriptStatus, string> = {
  pending: "Preparing",
  running: "Running",
  completed: "Script completed",
  failed: "Script failed",
  interrupted: "Interrupted",
  timed_out: "Timed out",
  unknown: "Status unavailable",
};

function toToolStatus(status: PreviewStatus): ToolStatus {
  if (status === "pending") return "pending";
  if (status === "running") return "running";
  if (status === "completed") return "completed";
  if (status === "timed_out") return "timed_out";
  if (status === "interrupted" || status === "cancelled" || status === "unknown") return "interrupted";
  return "failed";
}

function codexActionVerb(status: PreviewStatus): string {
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

function codexMarker(paint: ToolPaint, status: ToolStatus, kind: "bash" | "explore" | "mutation"): string {
  if (paint.noColor) return kind === "mutation" && status === "failed" ? "✘" : "•";
  return codexToolMarker(paint.theme, status, kind);
}

function scriptParentStatus(model: ScriptHeading): ToolStatus {
  if (model.status === "pending") return "pending";
  if (model.status === "running") return "running";
  if (model.status === "completed") return model.hasFailures ? "interrupted" : "completed";
  if (model.status === "timed_out") return "timed_out";
  if (model.status === "interrupted" || model.status === "unknown") return "interrupted";
  return "failed";
}

function formatSummaryCounts(model: ScriptHeading): string {
  const parts = [`${model.totalCalls}${model.incomplete ? "+" : ""} ${model.totalCalls === 1 ? "call" : "calls"}`];
  if (model.okCount > 0) parts.push(`${model.okCount} completed`);
  if (model.runningCount > 0) parts.push(`${model.runningCount} running`);
  if (model.errorCount > 0) parts.push(`${model.errorCount} failed`);
  if (model.cancelledCount > 0) parts.push(`${model.cancelledCount} cancelled`);
  if (model.unknownCount > 0) parts.push(`${model.unknownCount} unknown`);
  if (model.totalCost) parts.push(formatModelCost(model.totalCost));
  return parts.join(" · ");
}

export const codexToolPresentation: ToolPresentationSkin = {
  cacheId: "codex-ui-v1",
  discoveryIndentsResult: true,

  heading(
    model: ToolPreview,
    paint: ToolPaint,
    width: number,
    _surface: PreviewSurface,
    standaloneCall = false,
  ): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];
    const durText = formatRemoteDuration(model.durationMs);
    const durSuffix = durText ? paint.fg("dim", ` · ${durText}`) : "";

    // Read-only discovery tools align with Codex's Exploring / Explored visual family.
    if (model.kind !== "mcp-call") {
      const status = toToolStatus(model.status);
      const settled = status !== "pending" && status !== "running";
      const marker = codexMarker(paint, standaloneCall ? "pending" : status, "explore");
      const prefix = safeWidth >= 6 ? paint.fg("dim", "  └ ") : "";
      let detailBody: string;
      if (model.kind === "tool-search") {
        const query = typeof model.args.query === "string" ? cleanInlineText(model.args.query) : "";
        detailBody = `${paint.fg("accent", "Search")} ${paint.fg("text", `tools ${JSON.stringify(query)}`)}`;
      } else if (model.kind === "mcp-read-resource") {
        const server = typeof model.args.server === "string" ? cleanInlineText(model.args.server) : "";
        const uri = typeof model.args.uri === "string" ? cleanInlineText(model.args.uri) : "";
        const target = server && uri ? `${server}:${uri}` : (uri || server || "resource");
        detailBody = `${paint.fg("accent", "Read")} ${paint.fg("text", target)}`;
      } else {
        const server = typeof model.args.server === "string" && model.args.server.trim()
          ? cleanInlineText(model.args.server)
          : "all servers";
        const noun = model.kind === "mcp-list-templates" ? "MCP templates" : "MCP resources";
        detailBody = `${paint.fg("accent", "List")} ${paint.fg("text", `${noun} (${server})`)}`;
      }
      if (standaloneCall) {
        return [fitToWidth(`${marker} ${detailBody}`, safeWidth, ELLIPSIS_OPTIONS)];
      }
      const heading = fitToWidth(
        `${marker} ${paint.bold(paint.fg("toolTitle", settled ? "Explored" : "Exploring"))}${durSuffix}`,
        safeWidth,
        ELLIPSIS_OPTIONS,
      );
      return [heading, fitToWidth(`${prefix}${detailBody}`, safeWidth, ELLIPSIS_OPTIONS)];
    }

    const status = toToolStatus(model.status);
    const argsPart = safeWidth >= 36 && model.argumentSummary
      ? ` ${paint.fg("muted", `(${model.argumentSummary})`)}`
      : "";
    if (standaloneCall) {
      const marker = codexMarker(paint, "pending", "bash");
      return [fitToWidth(
        `${marker} ${paint.bold(paint.fg("toolTitle", model.label))}${argsPart}`,
        safeWidth,
        ELLIPSIS_OPTIONS,
      )];
    }
    const marker = codexMarker(paint, status, "bash");
    const verb = codexActionVerb(model.status);
    return [fitToWidth(
      `${marker} ${paint.bold(paint.fg("toolTitle", verb))} ${paint.fg("text", model.label)}${argsPart}${durSuffix}`,
      safeWidth,
      ELLIPSIS_OPTIONS,
    )];
  },

  connector(kind, _depth, _paint, _surface, width): string {
    if (width < 6) return "";
    if (kind === "continuation") return "    ";
    return "  └ ";
  },

  scriptHeading(model: ScriptHeading, paint: ToolPaint, width: number, standaloneCall = false): string {
    if (standaloneCall) {
      return fitToWidth(
        `${codexMarker(paint, "pending", "bash")} ${paint.bold(paint.fg("toolTitle", "Codemode"))}`,
        width,
        ELLIPSIS_OPTIONS,
      );
    }
    const marker = codexMarker(paint, scriptParentStatus(model), "bash");
    const dur = duration(model.durationMs);
    const durSuffix = dur ? paint.fg("dim", ` · ${dur}`) : "";
    return fitToWidth(
      `${marker} ${paint.bold(paint.fg("toolTitle", `Codemode · ${SCRIPT_LABELS[model.status]}`))}${durSuffix}`,
      width,
      ELLIPSIS_OPTIONS,
    );
  },

  scriptSummary(model: ScriptHeading, paint: ToolPaint, width: number): string {
    const lead = width >= 16 ? "  ├ " : "";
    return fitToWidth(paint.fg("dim", `${lead}${formatSummaryCounts(model)}`), width, ELLIPSIS_OPTIONS);
  },

  formatCodemodeCallLine(
    call: CodemodeCall,
    label: string,
    isLast: boolean,
    paint: ToolPaint,
    width: number,
    statusOverride?: PreviewStatus,
  ): string {
    const indent = width >= 16 ? "  " + "  ".repeat(Math.min(call.depth, 5)) : "";
    const branch = width >= 16 ? paint.fg("dim", `${indent}${isLast ? "└" : "├"} `) : "";
    const previewStatus = statusOverride ?? resolveCodemodeCallPreviewStatus(call);
    const glyph = previewStatus === "completed"
      ? paint.fg("success", "✓")
      : previewStatus === "running" || previewStatus === "pending"
        ? paint.fg("accent", "…")
        : previewStatus === "timed_out" || previewStatus === "interrupted" || previewStatus === "cancelled" || previewStatus === "unknown"
          ? paint.fg("warning", "⊘")
          : paint.fg("error", "✗");
    const statusTail = previewStatus === "completed"
      ? ""
      : ` · ${paint.fg(statusColor(previewStatus), formatRemoteStatusWord(previewStatus))}`;
    const dur = duration(call.durationMs);
    const cost = formatModelCost(call.cost);
    const meta = dur && cost ? `${dur} · ${cost}` : (dur || cost);
    const metaPart = meta ? paint.fg("dim", ` · ${meta}`) : "";
    return fitToWidth(`${branch}${glyph} ${paint.fg("text", label)}${statusTail}${metaPart}`, width, ELLIPSIS_OPTIONS);
  },

  formatCodemodeChildPrefix(depth: number, isLast: boolean, paint: ToolPaint): { first: string; cont: string } {
    const indent = "  " + "  ".repeat(Math.min(depth, 5));
    const raw = `${indent}${isLast ? "└" : "├"} `;
    return {
      first: paint.fg("dim", raw),
      cont: " ".repeat(raw.length),
    };
  },

  formatCodemodeNotice(kind, text, paint, width): string {
    const lead = width >= 16 ? "  " : "";
    return fitToWidth(`${lead}${paint.fg(kind, text)}`, width, ELLIPSIS_OPTIONS);
  },

  formatCodemodeOutputHeader(paint: ToolPaint, width: number): { header: string; lineIndent: string } {
    const indent = width >= 16 ? "    " : "";
    return {
      header: fitToWidth(paint.fg("dim", `${indent}Output to model`), width, ELLIPSIS_OPTIONS),
      lineIndent: indent,
    };
  },

  inspectorFrame(model: InspectorFrame, paint: ToolPaint): string[] {
    const { width, height, tab, calls, formatCallName, selected, scroll, detail, footer } = model;
    const safeWidth = normalizeWidth(width);
    const safeHeight = Math.max(4, height);
    if (safeWidth === 0) return [];

    const dur = duration(model.durationMs);
    const statusText = SCRIPT_LABELS[model.status];
    const titleLine = `${codexMarker(paint, model.status === "completed" ? "completed" : model.status === "running" ? "running" : "failed", "bash")} ${paint.bold(`${model.title} · ${statusText}`)}${dur ? paint.fg("dim", ` · ${dur}`) : ""}`;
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
    const content: string[] = [titleLine, tabsLine];

    if (tab === "Calls" && inner >= 90) {
      const leftW = Math.floor(inner * 0.4);
      const start = Math.max(0, selected - bodyHeight + 1);
      const count = Math.max(bodySlice.length, Math.min(bodyHeight, calls.length - start));
      for (let i = 0; i < count; i++) {
        const call = calls[start + i];
        const isSel = start + i === selected;
        const leftRaw = call
          ? `${isSel ? paint.fg("accent", "›") : " "} ${formatCallName(call)} · ${call.status}`
          : "";
        const leftFit = fitToWidth(leftRaw, leftW, ELLIPSIS_PAD_OPTIONS);
        content.push(`${leftFit}${paint.fg("borderMuted", " │ ")}${bodySlice[i] ?? ""}`);
      }
    } else if (hasNarrowHeader) {
      const call = calls[selected];
      const header = call ? `${selected + 1}/${calls.length} › ${formatCallName(call)} · ${call.status}` : "";
      if (header) content.push(paint.fg("accent", header));
      content.push(...bodySlice);
    } else {
      content.push(...bodySlice);
    }

    content.push(paint.fg("dim", footer[0]), paint.fg("dim", footer[1]));
    const bgAnsi = paint.noColor ? "" : composerSurfaceBgAnsi(paint.theme, false);

    if (borderless) {
      return content.slice(0, safeHeight).map((line) => paintOverlayBackground(line, safeWidth, bgAnsi));
    }

    const top = paint.fg("borderMuted", `┌${"─".repeat(Math.max(0, safeWidth - 2))}┐`);
    const bottom = paint.fg("borderMuted", `└${"─".repeat(Math.max(0, safeWidth - 2))}┘`);
    const borderBar = paint.fg("borderMuted", "│");
    const visibleContentCount = Math.min(content.length, safeHeight);
    const out = new Array<string>(visibleContentCount + 2);
    out[0] = fitToWidth(top, safeWidth, ELLIPSIS_DOTS_OPTIONS);
    for (let i = 0; i < visibleContentCount; i++) {
      const fittedInner = fitToWidth(content[i]!, inner, ELLIPSIS_PAD_OPTIONS);
      const framed = `${borderBar} ${fittedInner} ${borderBar}`;
      out[i + 1] = fitToWidth(paintOverlayBackground(framed, safeWidth, bgAnsi), safeWidth, ELLIPSIS_DOTS_OPTIONS);
    }
    out[visibleContentCount + 1] = fitToWidth(bottom, safeWidth, ELLIPSIS_DOTS_OPTIONS);
    return out;
  },

  themeFingerprint(theme: Theme, includesSyntax: boolean): string {
    const mode = colorModeOf(theme);
    const surface = isNoColor() ? "" : composerSurfaceBgAnsi(theme, false);
    const syntax = includesSyntax ? getEditSyntaxFingerprint(theme) : "";
    return `${mode}\0${surface}\0${syntax}`;
  },
};

function renderCodexExploreNested(
  kind: ExploreToolKind,
  call: CodemodeCall,
  rawText: string,
  details: unknown,
  theme: Theme,
  width: number,
): string[] {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0) return [];
  const paint = createToolPaint(theme);
  const status: ToolStatus = call.status === "running"
    ? "running"
    : call.status === "ok"
      ? "completed"
      : call.status === "cancelled"
        ? "interrupted"
        : "failed";
  const settled = status !== "running";
  const marker = codexMarker(paint, status, "explore");
  const heading = fitToWidth(
    `${marker} ${paint.bold(paint.fg("toolTitle", settled ? "Explored" : "Exploring"))}`,
    safeWidth,
    ELLIPSIS_OPTIONS,
  );
  const prefix = safeWidth >= 6 ? paint.fg("dim", "  └ ") : "";
  const indent = safeWidth >= 8 ? "    " : "";
  let detail: string;
  if (kind === "ls") {
    const path = typeof call.args.path === "string" && call.args.path.trim() ? cleanInlineText(call.args.path) : ".";
    detail = `${prefix}${paint.fg("accent", "List")} ${paint.fg("text", path)}`;
  } else {
    const pattern = typeof call.args.pattern === "string" ? cleanInlineText(call.args.pattern) : "";
    const path = typeof call.args.path === "string" && call.args.path.trim() ? cleanInlineText(call.args.path) : "";
    const target = pattern && path
      ? `${paint.fg("text", pattern)}${paint.fg("dim", " in ")}${paint.fg("text", path)}`
      : paint.fg("text", pattern || path || ".");
    detail = `${prefix}${paint.fg("accent", "Search")} ${target}`;
  }
  const out = [heading, fitToWidth(detail, safeWidth, ELLIPSIS_OPTIONS)];
  if (status === "failed" || status === "interrupted") {
    const first = cleanInlineText(rawText.split("\n", 1)[0] ?? "") || `${kind} failed`;
    out.push(fitToWidth(`${indent}${paint.fg(status === "failed" ? "error" : "warning", first)}`, safeWidth, ELLIPSIS_OPTIONS));
    return out;
  }
  const parsed = parseExploreOutput(kind, rawText, details, call.args);
  if (parsed.emptySentinel) {
    out.push(fitToWidth(`${indent}${paint.fg("dim", parsed.emptySentinel)}`, safeWidth, ELLIPSIS_OPTIONS));
  } else {
    const limit = Math.min(5, parsed.bodyLines.length);
    for (let i = 0; i < limit; i++) {
      out.push(fitToWidth(`${indent}${paint.fg("dim", cleanTerminalText(parsed.bodyLines[i]!))}`, safeWidth, ELLIPSIS_OPTIONS));
    }
    if (parsed.bodyLines.length > 5) {
      out.push(fitToWidth(`${indent}${paint.fg("dim", `… +${parsed.bodyLines.length - 5} more lines`)}`, safeWidth, ELLIPSIS_OPTIONS));
    }
  }
  return out;
}

function renderCodexPowerShellNested(
  call: CodemodeCall,
  rawText: string,
  theme: Theme,
  width: number,
): string[] {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0) return [];
  const paint = createToolPaint(theme);
  const status: ToolStatus = call.status === "running"
    ? "running"
    : call.status === "ok"
      ? "completed"
      : call.status === "cancelled"
        ? "interrupted"
        : "failed";
  const marker = codexMarker(paint, status, "bash");
  const verb = status === "running" ? "Running" : status === "completed" ? "Ran" : "Failed";
  const cmd = typeof call.args.command === "string" ? cleanInlineText(call.args.command) : "…";
  let styledCmd = paint.fg("text", cmd);
  if (!paint.noColor) {
    try {
      const textFg = typeof theme.getFgAnsi === "function" ? theme.getFgAnsi("text") : "";
      const first = highlightCode(cmd, "powershell")[0] ?? cmd;
      styledCmd = textFg ? paintForeground(first, textFg) : first;
    } catch {
      // Keep plain command text on unsupported grammar.
    }
  }
  const out = [fitToWidth(`${marker} ${paint.bold(paint.fg("toolTitle", verb))} ${styledCmd}`, safeWidth, ELLIPSIS_OPTIONS)];
  const elbow = safeWidth >= 6 ? "  └ " : "";
  const cont = safeWidth >= 6 ? "    " : "";
  const lines = (rawText.includes("\r") ? rawText.replace(/\r\n/gu, "\n") : rawText)
    .split("\n")
    .filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    if (status !== "running") out.push(fitToWidth(`${paint.fg("dim", `${elbow}(no output)`)}`, safeWidth, ELLIPSIS_OPTIONS));
    return out;
  }
  const shown = lines.slice(-3);
  for (let idx = 0; idx < shown.length; idx++) {
    out.push(fitToWidth(`${paint.fg("dim", idx === 0 ? elbow : cont)}${paint.fg("dim", cleanTerminalText(shown[idx]!))}`, safeWidth, ELLIPSIS_OPTIONS));
  }
  return out;
}

export function createCodexNestedExtraRenderers(): ReadonlyMap<string, NestedExtraRenderer> {
  const map = new Map<string, NestedExtraRenderer>();
  for (const kind of ["grep", "find", "ls"] as const) {
    map.set(kind, {
      render(call, captured, theme, width) {
        const rawText = captured ? extractResultText(captured.result.content) : (call.error ?? "");
        return renderCodexExploreNested(kind, call, rawText, captured?.result.details, theme, width);
      },
      themeFingerprint: (theme) => getToolThemeFingerprint(theme),
    });
  }
  map.set("powershell", {
    render(call, captured, theme, width) {
      const rawText = captured ? extractResultText(captured.result.content) : (call.error ?? "");
      return renderCodexPowerShellNested(call, rawText, theme, width);
    },
    themeFingerprint: (theme) => `${colorModeOf(theme)}\0${getEditSyntaxFingerprint(theme)}`,
  });
  return map;
}
