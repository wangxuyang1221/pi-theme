import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { CodemodeCall, ScriptStatus } from "../../../shared/ui/codemode-model.js";
import { duration } from "../../../shared/ui/codemode-view.js";
import {
  cleanInlineText,
  cleanTerminalText,
  extractResultText,
  parseExploreOutput,
  type ExploreToolKind,
} from "../../../shared/ui/explore-output.js";
import { fitToWidth, normalizeWidth } from "../../../shared/ui/layout.js";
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
import { isNoColor, paintOverlayBackground } from "../../../shared/ui/tool-preview-lines.js";
import type { ToolStatus } from "../../../shared/ui/tool-status.js";
import { CLAUDE_RGB, fgRgb } from "./claude-palette.js";
import { claudeCallHeading, claudeDot } from "./claude-tools.js";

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

function statusTokenOf(status: PreviewStatus): "error" | "warning" | "muted" {
  if (status === "failed") return "error";
  if (status === "interrupted" || status === "timed_out" || status === "cancelled" || status === "unknown") return "warning";
  return "muted";
}

function dot(paint: ToolPaint, status: ToolStatus): string {
  if (paint.noColor) return "●";
  return claudeDot(paint.theme, status);
}

function headingNoColorAware(
  paint: ToolPaint,
  status: ToolStatus,
  label: string,
  argText: string,
  width: number,
  suffix: string,
): string {
  if (paint.noColor) {
    return fitToWidth(`● ${label}(${argText})${suffix}`, width, { ellipsis: "…" });
  }
  return claudeCallHeading(paint.theme, status, label, argText, width, suffix);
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

export const claudeToolPresentation: ToolPresentationSkin = {
  cacheId: "claude-code-ui-v1",
  discoveryIndentsResult: false,

  heading(
    model: ToolPreview,
    paint: ToolPaint,
    width: number,
    _surface: PreviewSurface,
    standaloneCall = false,
  ): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];
    const status = toToolStatus(model.status);
    let argText = model.argumentSummary ?? "";
    if (model.kind === "tool-search" && typeof model.args.query === "string") {
      argText = JSON.stringify(cleanInlineText(model.args.query));
    } else if (model.kind === "mcp-read-resource") {
      argText = [model.args.server, model.args.uri]
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => cleanInlineText(v))
        .join(", ");
    } else if (model.kind === "mcp-list-resources" || model.kind === "mcp-list-templates") {
      argText = typeof model.args.server === "string" && model.args.server.trim()
        ? cleanInlineText(model.args.server)
        : "all";
    }
    if (standaloneCall) {
      return [headingNoColorAware(paint, "pending", model.label, safeWidth >= 36 ? argText : "", safeWidth, "")];
    }
    const durText = formatRemoteDuration(model.durationMs);
    const durSuffix = durText ? paint.fg("dim", ` · ${durText}`) : "";
    const statusSuffix = `${paint.fg(statusTokenOf(model.status), ` · ${formatRemoteStatusWord(model.status)}`)}${durSuffix}`;
    return [headingNoColorAware(paint, status, model.label, safeWidth >= 36 ? argText : "", safeWidth, statusSuffix)];
  },

  connector(kind, _depth, _paint, _surface, width): string {
    if (width < 7) return "";
    if (kind === "continuation") return "     ";
    return "  ⎿  ";
  },

  scriptHeading(model: ScriptHeading, paint: ToolPaint, width: number, standaloneCall = false): string {
    const title = paint.noColor
      ? "Code Mode"
      : paint.bold(fgRgb(CLAUDE_RGB.brightWhite, "Code Mode", paint.theme, "text"));
    if (standaloneCall) {
      return fitToWidth(`${dot(paint, "pending")} ${title}`, width, { ellipsis: "…" });
    }
    const marker = dot(paint, scriptParentStatus(model));
    const dur = duration(model.durationMs);
    const statusColorToken = model.status === "failed"
      ? "error"
      : model.status === "interrupted" || model.status === "timed_out" || model.status === "unknown"
        ? "warning"
        : "muted";
    const tail = `${paint.fg(statusColorToken, `· ${SCRIPT_LABELS[model.status]}`)}${dur ? paint.fg("dim", ` · ${dur}`) : ""}`;
    return fitToWidth(`${marker} ${title} ${tail}`, width, { ellipsis: "…" });
  },

  scriptSummary(model: ScriptHeading, paint: ToolPaint, width: number): string {
    const lead = width >= 16 ? paint.fg("dim", "  ⎿  ") : "";
    return fitToWidth(`${lead}${paint.fg("muted", formatSummaryCounts(model))}`, width, { ellipsis: "…" });
  },

  formatCodemodeCallLine(
    call: CodemodeCall,
    label: string,
    _isLast: boolean,
    paint: ToolPaint,
    width: number,
    statusOverride?: PreviewStatus,
  ): string {
    const indent = width >= 16 ? "     " + "  ".repeat(Math.min(call.depth, 5)) : "";
    const previewStatus = statusOverride ?? resolveCodemodeCallPreviewStatus(call);
    const marker = dot(paint, toToolStatus(previewStatus));
    const statusPart = paint.fg(statusTokenOf(previewStatus), `· ${formatRemoteStatusWord(previewStatus)}`);
    const dur = duration(call.durationMs);
    const cost = formatModelCost(call.cost);
    const meta = [dur, cost].filter(Boolean).join(" · ");
    const metaPart = meta ? paint.fg("dim", ` · ${meta}`) : "";
    return fitToWidth(`${indent}${marker} ${paint.fg("text", label)} ${statusPart}${metaPart}`, width, { ellipsis: "…" });
  },

  formatCodemodeChildPrefix(depth: number, _isLast: boolean, _paint: ToolPaint): { first: string; cont: string } {
    const indent = "     " + "  ".repeat(Math.min(depth, 5));
    return { first: indent, cont: indent };
  },

  formatCodemodeNotice(kind, text, paint, width): string {
    const lead = width >= 16 ? paint.fg("dim", "  ⎿  ") : "";
    return fitToWidth(`${lead}${paint.fg(kind, text)}`, width, { ellipsis: "…" });
  },

  formatCodemodeOutputHeader(paint: ToolPaint, width: number): { header: string; lineIndent: string } {
    const lead = width >= 16 ? paint.fg("dim", "  ⎿  ") : "";
    return {
      header: fitToWidth(`${lead}${paint.fg("muted", "Output to model")}`, width, { ellipsis: "…" }),
      lineIndent: width >= 16 ? "     " : "",
    };
  },

  inspectorFrame(model: InspectorFrame, paint: ToolPaint): string[] {
    const { width, height, tab, calls, formatCallName, selected, scroll, detail, footer } = model;
    const safeWidth = normalizeWidth(width);
    const safeHeight = Math.max(4, height);
    if (safeWidth === 0) return [];

    const dur = duration(model.durationMs);
    const statusText = SCRIPT_LABELS[model.status];
    const marker = dot(paint, model.status === "completed" ? "completed" : model.status === "running" ? "running" : "failed");
    const titleLine = `${marker} ${paint.bold(`Code Mode inspector (${statusText}${dur ? ` · ${dur}` : ""})`)}`;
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
          ? `${isSel ? paint.fg("accent", "❯") : " "} ${formatCallName(call)} · ${call.status}`
          : "";
        const leftFit = fitToWidth(leftRaw, leftW, { ellipsis: "…", pad: true });
        content.push(`${leftFit}${paint.fg("borderMuted", " │ ")}${bodySlice[i] ?? ""}`);
      }
    } else if (hasNarrowHeader) {
      const call = calls[selected];
      const header = call ? `${selected + 1}/${calls.length} ❯ ${formatCallName(call)} · ${call.status}` : "";
      if (header) content.push(paint.fg("accent", header));
      content.push(...bodySlice);
    } else {
      content.push(...bodySlice);
    }

    content.push(paint.fg("dim", footer[0]), paint.fg("dim", footer[1]));
    const bgAnsi = !paint.noColor && typeof paint.theme.getBgAnsi === "function"
      ? paint.theme.getBgAnsi("toolPendingBg")
      : "";

    if (borderless) {
      return content.slice(0, safeHeight).map((line) => paintOverlayBackground(line, safeWidth, bgAnsi));
    }

    const top = paint.fg("accent", `╭${"─".repeat(Math.max(0, safeWidth - 2))}╮`);
    const bottom = paint.fg("accent", `╰${"─".repeat(Math.max(0, safeWidth - 2))}╯`);
    const middle = content.slice(0, safeHeight).map((line) => {
      const fittedInner = fitToWidth(line, inner, { ellipsis: "…", pad: true });
      const framed = `${paint.fg("accent", "│")} ${fittedInner} ${paint.fg("accent", "│")}`;
      return paintOverlayBackground(framed, safeWidth, bgAnsi);
    });
    return [top, ...middle, bottom].map((l) => truncateToWidth(l, safeWidth));
  },

  themeFingerprint(theme: Theme, includesSyntax: boolean): string {
    const mode = typeof theme.getColorMode === "function" ? theme.getColorMode() : "truecolor";
    const terra = isNoColor() ? "" : fgRgb(CLAUDE_RGB.terracotta, "x", theme, "accent");
    const white = isNoColor() ? "" : fgRgb(CLAUDE_RGB.brightWhite, "x", theme, "text");
    const syntax = includesSyntax ? getEditSyntaxFingerprint(theme) : "";
    return `${mode}\0${terra}\0${white}\0${syntax}`;
  },
};

function renderClaudeExploreNested(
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
  const label = kind === "grep" ? "Search" : kind === "find" ? "Glob" : "List";
  let argText = "";
  if (kind === "grep") {
    const p = typeof call.args.pattern === "string" ? cleanInlineText(call.args.pattern) : "";
    const path = typeof call.args.path === "string" ? `, path: "${cleanInlineText(call.args.path)}"` : "";
    argText = `pattern: "${p}"${path}`;
  } else if (kind === "find") {
    argText = typeof call.args.pattern === "string" ? `pattern: "${cleanInlineText(call.args.pattern)}"` : "";
  } else {
    argText = typeof call.args.path === "string" ? cleanInlineText(call.args.path) : ".";
  }
  const out = [headingNoColorAware(paint, status, label, argText, safeWidth, "")];
  const lead = safeWidth >= 7 ? paint.fg("dim", "  ⎿  ") : "";
  const cont = safeWidth >= 7 ? "     " : "";

  if (status === "failed" || status === "interrupted") {
    const first = cleanInlineText(rawText.split("\n", 1)[0] ?? "") || "Failed";
    out.push(fitToWidth(`${lead}${paint.fg(status === "failed" ? "error" : "warning", first)}`, safeWidth, { ellipsis: "…" }));
    return out;
  }

  const parsed = parseExploreOutput(kind, rawText, details, call.args);
  if (parsed.emptySentinel) {
    out.push(fitToWidth(`${lead}${paint.fg("muted", parsed.emptySentinel)}`, safeWidth, { ellipsis: "…" }));
    return out;
  }
  const noun = kind === "grep"
    ? (parsed.hasGrepContext ? (parsed.itemCount === 1 ? "line" : "lines") : (parsed.itemCount === 1 ? "match" : "matches"))
    : kind === "find"
      ? (parsed.itemCount === 1 ? "file" : "files")
      : (parsed.itemCount === 1 ? "entry" : "entries");
  const summary = kind === "ls" ? `${parsed.itemCount} ${noun}` : `Found ${parsed.itemCount} ${noun}`;
  out.push(fitToWidth(`${lead}${paint.fg("muted", summary)}`, safeWidth, { ellipsis: "…" }));
  for (const line of parsed.bodyLines.slice(0, 5)) {
    out.push(fitToWidth(`${cont}${paint.fg("toolOutput", cleanTerminalText(line))}`, safeWidth, { ellipsis: "…" }));
  }
  if (parsed.bodyLines.length > 5) {
    out.push(fitToWidth(`${cont}${paint.fg("dim", `… +${parsed.bodyLines.length - 5} more lines`)}`, safeWidth, { ellipsis: "…" }));
  }
  return out;
}

function renderClaudePowerShellNested(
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
  const cmd = typeof call.args.command === "string" ? cleanInlineText(call.args.command) : "";
  const out = [headingNoColorAware(paint, status, "PowerShell", cmd, safeWidth, "")];
  const lead = safeWidth >= 7 ? paint.fg("dim", "  ⎿  ") : "";
  const cont = safeWidth >= 7 ? "     " : "";
  const lines = rawText.replace(/\r\n/gu, "\n").split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    if (status !== "running") out.push(fitToWidth(`${lead}${paint.fg("dim", "(no output)")}`, safeWidth, { ellipsis: "…" }));
    return out;
  }
  lines.slice(-3).forEach((line, idx) => {
    out.push(fitToWidth(`${idx === 0 ? lead : cont}${paint.fg("toolOutput", cleanTerminalText(line))}`, safeWidth, { ellipsis: "…" }));
  });
  return out;
}

export function createClaudeNestedExtraRenderers(): ReadonlyMap<string, NestedExtraRenderer> {
  const map = new Map<string, NestedExtraRenderer>();
  for (const kind of ["grep", "find", "ls"] as const) {
    map.set(kind, {
      render(call, captured, theme, width) {
        const rawText = captured ? extractResultText(captured.result.content) : (call.error ?? "");
        return renderClaudeExploreNested(kind, call, rawText, captured?.result.details, theme, width);
      },
      themeFingerprint: (theme) => claudeToolPresentation.themeFingerprint(theme, false),
    });
  }
  map.set("powershell", {
    render(call, captured, theme, width) {
      const rawText = captured ? extractResultText(captured.result.content) : (call.error ?? "");
      return renderClaudePowerShellNested(call, rawText, theme, width);
    },
    themeFingerprint: (theme) => claudeToolPresentation.themeFingerprint(theme, false),
  });
  return map;
}
