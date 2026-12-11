import type { Theme } from "@earendil-works/pi-coding-agent";
import type { CodemodeCall, ScriptStatus } from "../../../shared/ui/codemode-model.js";
import { duration } from "../../../shared/ui/codemode-view.js";
import { cleanInlineText } from "../../../shared/ui/explore-output.js";
import { normalizeWidth } from "../../../shared/ui/layout.js";
import {
  formatModelCost,
  formatRemoteDuration,
  formatRemoteStatusWord,
  resolveCodemodeCallPreviewStatus,
  type InspectorFrame,
  type PreviewStatus,
  type PreviewSurface,
  type ScriptHeading,
  type ToolPaint,
  type ToolPresentationSkin,
  type ToolPreview,
} from "../../../shared/ui/mcp-tool-preview.js";
import { getToolThemeFingerprint } from "../../../shared/ui/theme-fingerprint.js";
import { paintOverlayBackground } from "../../../shared/ui/tool-preview-lines.js";
import { fitTextNoColor } from "./palette.js";
import { agHeading, agRail, agToolMarker, type AgToolStatus } from "./tool-grammar.js";

const CONT_INDENTS = ["    ", "      ", "        ", "          ", "            ", "              "] as const;

function scriptStatusToMarkerStatus(model: ScriptHeading): AgToolStatus {
  if (model.status === "pending") return "pending";
  if (model.status === "running") return "running";
  if (model.status === "completed") return model.hasFailures ? "partial" : "completed";
  return model.status;
}

function formatSummaryCounts(model: ScriptHeading): string {
  const parts = [`${model.totalCalls}${model.incomplete ? "+" : ""} ${model.totalCalls === 1 ? "call" : "calls"}`];
  if (model.okCount > 0) parts.push(`${model.okCount} ok`);
  if (model.runningCount > 0) parts.push(`${model.runningCount} running`);
  if (model.errorCount > 0) parts.push(`${model.errorCount} failed`);
  if (model.cancelledCount > 0) parts.push(`${model.cancelledCount} cancelled`);
  if (model.unknownCount > 0) parts.push(`${model.unknownCount} unknown`);
  if (model.totalCost) parts.push(formatModelCost(model.totalCost));
  return parts.join(" · ");
}

function scriptVerb(status: ScriptStatus): string {
  switch (status) {
    case "pending": return "Preparing script";
    case "running": return "Running script";
    case "completed": return "Script completed";
    case "failed": return "Script failed";
    case "interrupted": return "Script interrupted";
    case "timed_out": return "Script timed out";
    case "unknown": return "Script status unavailable";
  }
}

function mcpActionVerb(status: PreviewStatus): string {
  switch (status) {
    case "pending": return "Preparing";
    case "running": return "Calling";
    case "completed": return "Called";
    case "failed": return "Failed";
    case "interrupted": return "Interrupted";
    case "timed_out": return "Timed out";
    case "cancelled": return "Cancelled";
    case "unknown": return "Status unavailable";
  }
}

export const antigravityToolPresentation: ToolPresentationSkin = {
  cacheId: "antigravity-ui-v1",
  discoveryIndentsResult: false,

  heading(
    model: ToolPreview,
    paint: ToolPaint,
    width: number,
    surface: PreviewSurface,
    standaloneCall = false,
  ): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];
    const active = model.status === "pending" || model.status === "running";
    const dur = formatRemoteDuration(model.durationMs);
    const metaParts: string[] = [];
    if (model.progress && active) metaParts.push(cleanInlineText(model.progress));
    if (model.summary && model.kind === "tool-search") metaParts.push(cleanInlineText(model.summary));
    if (dur) metaParts.push(dur);
    if (!active && model.status !== "completed" && model.kind !== "mcp-call") {
      metaParts.push(formatRemoteStatusWord(model.status));
    }
    const meta = metaParts.join(" · ");

    let verb = mcpActionVerb(model.status);
    let target = model.label;

    if (model.kind === "mcp-call") {
      const argsPart = safeWidth >= 36 && model.argumentSummary ? ` (${model.argumentSummary})` : "";
      if (standaloneCall) {
        return [
          fitTextNoColor(
            `${agToolMarker(paint, "pending")} ${paint.bold(paint.fg("toolTitle", model.label))}${argsPart ? paint.fg("muted", argsPart) : ""}`,
            safeWidth,
            paint.noColor,
            { ellipsis: "…" },
          ),
        ];
      }
      target = argsPart ? `${model.label}${argsPart}` : model.label;
    } else if (model.kind === "tool-search") {
      verb = standaloneCall ? "Search tools" : active ? "Searching tools" : "Searched tools";
      target = typeof model.args.query === "string"
        ? JSON.stringify(cleanInlineText(model.args.query))
        : model.argumentSummary ?? "";
    } else if (model.kind === "mcp-list-resources") {
      verb = standaloneCall ? "List resources" : active ? "Listing resources" : "Listed resources";
      target = typeof model.args.server === "string" ? cleanInlineText(model.args.server) : "";
    } else if (model.kind === "mcp-list-templates") {
      verb = standaloneCall ? "List resource templates" : active ? "Listing resource templates" : "Listed resource templates";
      target = typeof model.args.server === "string" ? cleanInlineText(model.args.server) : "";
    } else if (model.kind === "mcp-read-resource") {
      verb = standaloneCall ? "Read resource" : active ? "Reading resource" : "Read resource";
      const srv = typeof model.args.server === "string" ? cleanInlineText(model.args.server) : "";
      const uri = typeof model.args.uri === "string" ? cleanInlineText(model.args.uri) : "";
      target = srv && uri ? `${srv}:${uri}` : uri || srv;
    }

    if (standaloneCall) {
      return [
        agHeading({
          paint,
          status: "pending",
          verb,
          target,
          width: safeWidth,
        }),
      ];
    }

    if (surface === "inspector") {
      return [
        fitTextNoColor(
          `${agToolMarker(paint, model.status)} ${paint.bold(paint.fg("toolTitle", verb))}${target ? `  ${paint.fg("text", target)}` : ""}${meta ? `  ${paint.fg("dim", `· ${meta}`)}` : ""}`,
          safeWidth,
          paint.noColor,
          { ellipsis: "…" },
        ),
      ];
    }

    return [
      agHeading({
        paint,
        status: model.status,
        verb,
        target,
        meta,
        width: safeWidth,
      }),
    ];
  },

  connector(kind, depth, paint, _surface, width): string {
    const safeWidth = normalizeWidth(width);
    if (safeWidth < 8) return "";
    if (kind === "continuation") {
      const clamped = depth <= 0 ? 0 : depth > 5 ? 5 : depth;
      return CONT_INDENTS[clamped]!;
    }
    return agRail(paint, safeWidth, depth);
  },

  scriptHeading(model: ScriptHeading, paint: ToolPaint, width: number, standaloneCall = false): string {
    const safeWidth = normalizeWidth(width);
    if (standaloneCall) {
      return fitTextNoColor(
        `${agToolMarker(paint, "pending")} ${paint.bold(paint.fg("toolTitle", "Codemode"))}`,
        safeWidth,
        paint.noColor,
        { ellipsis: "…" },
      );
    }
    const dur = duration(model.durationMs);
    return agHeading({
      paint,
      status: scriptStatusToMarkerStatus(model),
      verb: scriptVerb(model.status),
      meta: dur ?? "",
      width: safeWidth,
    });
  },

  scriptSummary(model: ScriptHeading, paint: ToolPaint, width: number): string {
    const safeWidth = normalizeWidth(width);
    return fitTextNoColor(`${agRail(paint, safeWidth)}${paint.fg("muted", formatSummaryCounts(model))}`, safeWidth, paint.noColor, { ellipsis: "…" });
  },

  formatCodemodeCallLine(
    call: CodemodeCall,
    label: string,
    _isLast: boolean,
    paint: ToolPaint,
    width: number,
    statusOverride?: PreviewStatus,
  ): string {
    const safeWidth = normalizeWidth(width);
    const status = statusOverride ?? resolveCodemodeCallPreviewStatus(call);
    const dur = duration(call.durationMs);
    const cost = formatModelCost(call.cost);
    const metaParts: string[] = [];
    if (status !== "completed") metaParts.push(formatRemoteStatusWord(status));
    if (dur) metaParts.push(dur);
    if (cost) metaParts.push(cost);
    const meta = metaParts.join(" · ");
    const prefix = agRail(paint, safeWidth, call.depth);
    const marker = agToolMarker(paint, status);
    return fitTextNoColor(
      `${prefix}${marker} ${paint.fg("text", label)}${meta ? `  ${paint.fg("dim", `· ${meta}`)}` : ""}`,
      safeWidth,
      paint.noColor,
      { ellipsis: "…" },
    );
  },

  formatCodemodeChildPrefix(depth: number, _isLast: boolean, paint: ToolPaint) {
    const childDepth = depth + 1;
    const clamped = childDepth <= 0 ? 0 : childDepth > 5 ? 5 : childDepth;
    const first = agRail(paint, 80, childDepth);
    const cont = CONT_INDENTS[clamped]!;
    return { first, cont };
  },

  formatCodemodeNotice(kind, text, paint, width): string {
    const safeWidth = normalizeWidth(width);
    return fitTextNoColor(`${agRail(paint, safeWidth)}${paint.fg(kind, text)}`, safeWidth, paint.noColor, { ellipsis: "…" });
  },

  formatCodemodeOutputHeader(paint: ToolPaint, width: number) {
    const safeWidth = normalizeWidth(width);
    return {
      header: fitTextNoColor(`${agRail(paint, safeWidth)}${paint.fg("muted", "output to model")}`, safeWidth, paint.noColor, { ellipsis: "…" }),
      lineIndent: "    ",
    };
  },

  inspectorFrame(model: InspectorFrame, paint: ToolPaint): string[] {
    const safeWidth = normalizeWidth(model.width);
    if (safeWidth === 0) return [];
    const bg = paint.noColor ? "" : paint.theme.getBgAnsi("toolPendingBg");
    const dur = duration(model.durationMs);
    const headerTitle = `${paint.bold(paint.fg("accent", "▴"))} ${paint.bold(paint.fg("toolTitle", model.title || "Script inspector"))}${dur ? paint.fg("dim", `  · ${dur}`) : ""}`;
    const tabs = (["Calls", "Script", "Output"] as const)
      .map((t) => (t === model.tab ? paint.bold(paint.fg("accent", `▸ ${t}`)) : paint.fg("muted", `  ${t}`)))
      .join("  ");

    const framed = safeWidth >= 24;
    const inner = framed ? safeWidth - 4 : safeWidth;
    const bodyHeight = Math.max(3, model.height - (framed ? 6 : 4));

    const contentLines: string[] = [];
    if (model.tab === "Calls" && inner >= 90 && model.calls.length > 0) {
      const leftW = Math.max(24, Math.floor(inner * 0.4));
      const rightW = Math.max(20, inner - leftW - 3);
      const divider = ` ${paint.fg("borderMuted", "│")} `;
      const maxListStart = Math.max(0, model.calls.length - bodyHeight);
      const listStart = Math.max(0, Math.min(model.selected - Math.floor(bodyHeight / 2), maxListStart));
      const clampedScroll = Math.max(0, Math.min(model.scroll, Math.max(0, model.detail.length - bodyHeight)));
      for (let row = 0; row < bodyHeight; row++) {
        const callIndex = listStart + row;
        const call = model.calls[callIndex];
        let leftCell = "";
        if (call) {
          const selected = callIndex === model.selected;
          const marker = selected ? paint.bold(paint.fg("accent", "▸")) : " ";
          const name = model.formatCallName(call);
          leftCell = fitTextNoColor(`${marker} ${selected ? paint.bold(paint.fg("text", name)) : paint.fg("muted", name)}`, leftW, paint.noColor, { pad: true, ellipsis: "…" });
        } else {
          leftCell = " ".repeat(leftW);
        }
        const detailLine = model.detail[clampedScroll + row] ?? "";
        const rightCell = fitTextNoColor(detailLine, rightW, paint.noColor, { pad: true, ellipsis: "…" });
        contentLines.push(`${leftCell}${divider}${rightCell}`);
      }
    } else {
      if (model.tab === "Calls" && model.calls.length > 0) {
        const sel = model.calls[model.selected];
        if (sel) {
          contentLines.push(
            fitTextNoColor(
              `${paint.fg("dim", `${model.selected + 1}/${model.calls.length}`)} ${paint.bold(paint.fg("accent", "▸"))} ${paint.fg("text", model.formatCallName(sel))}`,
              inner,
              paint.noColor,
              { ellipsis: "…" },
            ),
          );
        }
      }
      const detailLimit = Math.max(1, bodyHeight - contentLines.length);
      const clampedScroll = Math.max(0, Math.min(model.scroll, Math.max(0, model.detail.length - detailLimit)));
      for (let i = 0; i < detailLimit; i++) {
        contentLines.push(fitTextNoColor(model.detail[clampedScroll + i] ?? "", inner, paint.noColor, { ellipsis: "…" }));
      }
    }

    const borderBar = framed ? paint.fg("borderMuted", "│") : "";
    const wrapRow = (text: string): string => {
      if (!framed) {
        const fitted = fitTextNoColor(text, safeWidth, paint.noColor, { pad: Boolean(bg), ellipsis: "…" });
        return bg ? paintOverlayBackground(fitted, safeWidth, bg) : fitted;
      }
      const fittedInner = fitTextNoColor(text, inner, paint.noColor, { pad: true, ellipsis: "…" });
      const row = `${borderBar} ${fittedInner} ${borderBar}`;
      return bg ? paintOverlayBackground(row, safeWidth, bg) : row;
    };

    const out: string[] = [];
    if (framed) {
      const top = paint.fg("borderMuted", `╭${"─".repeat(safeWidth - 2)}╮`);
      out.push(bg ? paintOverlayBackground(top, safeWidth, bg) : top);
    }
    out.push(wrapRow(headerTitle));
    out.push(wrapRow(tabs));
    for (const line of contentLines) out.push(wrapRow(line));
    for (const foot of model.footer) out.push(wrapRow(paint.fg("dim", foot)));
    if (framed) {
      const bot = paint.fg("borderMuted", `╰${"─".repeat(safeWidth - 2)}╯`);
      out.push(bg ? paintOverlayBackground(bot, safeWidth, bg) : bot);
    }
    return out;
  },

  themeFingerprint(theme: Theme, includesSyntax: boolean): string {
    return getToolThemeFingerprint(theme, { syntax: includesSyntax });
  },
};
