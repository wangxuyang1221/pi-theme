import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import type { CodemodeCall } from "../../../shared/ui/codemode-model.js";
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
  formatMcpActionVerb,
  formatModelCost,
  formatRemoteDuration,
  formatRemoteStatusWord,
  formatScriptSummaryCounts,
  previewStatusToToolStatus,
  renderFramedInspector,
  resolveCodemodeCallPreviewStatus,
  SCRIPT_STATUS_LABELS,
  scriptParentToolStatus,
  type InspectorFrame,
  type NestedExtraRenderer,
  type PreviewStatus,
  type PreviewSurface,
  type ScriptHeading,
  type ToolPaint,
  type ToolPresentationSkin,
  type ToolPreview,
} from "../../../shared/ui/mcp-tool-preview.js";
import { isNoColor } from "../../../shared/ui/no-color.js";
import { getEditSyntaxFingerprint } from "../../../shared/ui/syntax-palette.js";
import type { ToolStatus } from "../../../shared/ui/tool-status.js";
import { codexToolMarker, colorModeOf, composerSurfaceBgAnsi } from "./codex-palette.js";

function codexMarker(paint: ToolPaint, status: ToolStatus, kind: "bash" | "explore" | "mutation"): string {
  if (paint.noColor) return kind === "mutation" && status === "failed" ? "✘" : "•";
  return codexToolMarker(paint.theme, status, kind);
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

    if (model.kind !== "mcp-call") {
      const status = previewStatusToToolStatus(model.status);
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
        return [fitToWidth(`${marker} ${detailBody}`, safeWidth, { ellipsis: "…" })];
      }
      const heading = fitToWidth(
        `${marker} ${paint.bold(paint.fg("toolTitle", settled ? "Explored" : "Exploring"))}${durSuffix}`,
        safeWidth,
        { ellipsis: "…" },
      );
      return [heading, fitToWidth(`${prefix}${detailBody}`, safeWidth, { ellipsis: "…" })];
    }

    const status = previewStatusToToolStatus(model.status);
    const argsPart = safeWidth >= 36 && model.argumentSummary
      ? ` ${paint.fg("muted", `(${model.argumentSummary})`)}`
      : "";
    if (standaloneCall) {
      const marker = codexMarker(paint, "pending", "bash");
      return [fitToWidth(
        `${marker} ${paint.bold(paint.fg("toolTitle", model.label))}${argsPart}`,
        safeWidth,
        { ellipsis: "…" },
      )];
    }
    const marker = codexMarker(paint, status, "bash");
    const verb = formatMcpActionVerb(model.status);
    return [fitToWidth(
      `${marker} ${paint.bold(paint.fg("toolTitle", verb))} ${paint.fg("text", model.label)}${argsPart}${durSuffix}`,
      safeWidth,
      { ellipsis: "…" },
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
        { ellipsis: "…" },
      );
    }
    const marker = codexMarker(paint, scriptParentToolStatus(model), "bash");
    const dur = duration(model.durationMs);
    const durSuffix = dur ? paint.fg("dim", ` · ${dur}`) : "";
    return fitToWidth(
      `${marker} ${paint.bold(paint.fg("toolTitle", `Codemode · ${SCRIPT_STATUS_LABELS[model.status]}`))}${durSuffix}`,
      width,
      { ellipsis: "…" },
    );
  },

  scriptSummary(model: ScriptHeading, paint: ToolPaint, width: number): string {
    const lead = width >= 16 ? "  ├ " : "";
    return fitToWidth(paint.fg("dim", `${lead}${formatScriptSummaryCounts(model)}`), width, { ellipsis: "…" });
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
    const meta = [dur, cost].filter(Boolean).join(" · ");
    const metaPart = meta ? paint.fg("dim", ` · ${meta}`) : "";
    return fitToWidth(`${branch}${glyph} ${paint.fg("text", label)}${statusTail}${metaPart}`, width, { ellipsis: "…" });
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
    return fitToWidth(`${lead}${paint.fg(kind, text)}`, width, { ellipsis: "…" });
  },

  formatCodemodeOutputHeader(paint: ToolPaint, width: number): { header: string; lineIndent: string } {
    const indent = width >= 16 ? "    " : "";
    return {
      header: fitToWidth(paint.fg("dim", `${indent}Output to model`), width, { ellipsis: "…" }),
      lineIndent: indent,
    };
  },

  inspectorFrame(model: InspectorFrame, paint: ToolPaint): string[] {
    const dur = duration(model.durationMs);
    const statusText = SCRIPT_STATUS_LABELS[model.status];
    const titleLine = `${codexMarker(paint, previewStatusToToolStatus(model.status), "bash")} ${paint.bold(`${model.title} · ${statusText}`)}${dur ? paint.fg("dim", ` · ${dur}`) : ""}`;
    return renderFramedInspector(model, paint, {
      titleLine,
      selectedGlyph: "›",
      borderToken: "borderMuted",
      corners: ["┌", "┐", "└", "┘"],
      bgAnsi: paint.noColor ? "" : composerSurfaceBgAnsi(paint.theme),
    });
  },

  themeFingerprint(theme: Theme, includesSyntax: boolean): string {
    const mode = colorModeOf(theme);
    const surface = isNoColor() ? "" : composerSurfaceBgAnsi(theme);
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
    { ellipsis: "…" },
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
  const out = [heading, fitToWidth(detail, safeWidth, { ellipsis: "…" })];
  if (status === "failed" || status === "interrupted") {
    const first = cleanInlineText(rawText.split("\n", 1)[0] ?? "") || `${kind} failed`;
    out.push(fitToWidth(`${indent}${paint.fg(status === "failed" ? "error" : "warning", first)}`, safeWidth, { ellipsis: "…" }));
    return out;
  }
  const parsed = parseExploreOutput(kind, rawText, details, call.args);
  if (parsed.emptySentinel) {
    out.push(fitToWidth(`${indent}${paint.fg("dim", parsed.emptySentinel)}`, safeWidth, { ellipsis: "…" }));
  } else {
    for (const line of parsed.bodyLines.slice(0, 5)) {
      out.push(fitToWidth(`${indent}${paint.fg("dim", cleanTerminalText(line))}`, safeWidth, { ellipsis: "…" }));
    }
    if (parsed.bodyLines.length > 5) {
      out.push(fitToWidth(`${indent}${paint.fg("dim", `… +${parsed.bodyLines.length - 5} more lines`)}`, safeWidth, { ellipsis: "…" }));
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
  if (!paint.noColor && cmd.length <= 4096) {
    try {
      const textFg = typeof theme.getFgAnsi === "function" ? theme.getFgAnsi("text") : "";
      const first = highlightCode(cmd, "powershell")[0] ?? cmd;
      styledCmd = textFg ? paintForeground(first, textFg) : first;
    } catch {
      // Keep plain command text on unsupported grammar.
    }
  }
  const out = [fitToWidth(`${marker} ${paint.bold(paint.fg("toolTitle", verb))} ${styledCmd}`, safeWidth, { ellipsis: "…" })];
  const elbow = safeWidth >= 6 ? "  └ " : "";
  const cont = safeWidth >= 6 ? "    " : "";
  const lines = rawText.replace(/\r\n/gu, "\n").split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    if (status !== "running") out.push(fitToWidth(`${paint.fg("dim", `${elbow}(no output)`)}`, safeWidth, { ellipsis: "…" }));
    return out;
  }
  const shown = lines.slice(-3);
  shown.forEach((line, idx) => {
    out.push(fitToWidth(`${paint.fg("dim", idx === 0 ? elbow : cont)}${paint.fg("dim", cleanTerminalText(line))}`, safeWidth, { ellipsis: "…" }));
  });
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
      themeFingerprint: (theme) => `${colorModeOf(theme)}\0${theme.fg("accent", "x")}\0${theme.fg("toolTitle", "x")}`,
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
