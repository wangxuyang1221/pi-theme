import {
  highlightCode,
  type ExtensionAPI,
  type KeybindingsManager,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { clearShellStream, expandedShellRows, type ShellStream } from "../../../shared/ui/shell-output.js";
import type { ResultCapture } from "../../../shared/ui/codemode-data.js";
import type { CodemodeCall } from "../../../shared/ui/codemode-model.js";
import {
  cleanInlineText,
  cleanTerminalText,
  extractResultText,
  parseExploreOutput,
  resolveExploreCallStatus,
  wrapExpandedLines,
  type ExploreToolKind,
} from "../../../shared/ui/explore-output.js";
import { hostKeybindingHints, type HostKeybindingHints } from "../../../shared/ui/keybinding-hints.js";
import {
  wrapTextWithAnsiFast,
  normalizeOutputPad,
  normalizeWidth,
  padOutputLines,
  resolveOutputPad,
} from "../../../shared/ui/layout.js";
import { createToolPaint, type NestedExtraRenderer, type PreviewStatus } from "../../../shared/ui/mcp-tool-preview.js";
import { ResponsiveLinesComponent } from "../../../shared/ui/responsive-lines.js";
import { getToolThemeFingerprint } from "../../../shared/ui/theme-fingerprint.js";
import { bashFailureStatus, type ToolStatus } from "../../../shared/ui/tool-status.js";
import { appendBashFooterNotices, parseBashOutput } from "./bash-layout.js";
import { agPaint, fitText } from "./palette.js";
import { agHeading, agRail, agRailWidth, agTruncationRow } from "./tool-grammar.js";

interface DiscoveryState extends ShellStream {
  summaryMeta?: string;
  settledStatus?: ToolStatus;
  callComponent?: ResponsiveLinesComponent;
  args?: Record<string, unknown>;
}

const MAX_HIGHLIGHT_CMD_CHARS = 4096;

function highlightPowershellCommand(command: string, noColor: boolean): string {
  if (noColor || !command || command.length > MAX_HIGHLIGHT_CMD_CHARS) return command;
  try {
    return highlightCode(command, "powershell")[0] ?? command;
  } catch {
    return command;
  }
}

function updatePadded(
  last: unknown,
  outputPad: number | undefined,
  renderInner: (innerWidth: number) => string[],
): ResponsiveLinesComponent {
  const padSetting = normalizeOutputPad(outputPad);
  const component = last instanceof ResponsiveLinesComponent ? last : new ResponsiveLinesComponent();
  component.setRenderer((width: number) => {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];
    const pad = resolveOutputPad(safeWidth, padSetting);
    return padOutputLines(renderInner(Math.max(1, safeWidth - pad * 2)), safeWidth, pad);
  }, { linesAlreadyFit: true });
  return component;
}

function formatExploreTarget(
  kind: ExploreToolKind,
  args: Record<string, unknown>,
): { verb: string; doneVerb: string; target: string } {
  const path = typeof args.path === "string" && args.path.trim() ? cleanInlineText(args.path) : "";
  if (kind === "grep") {
    const pattern = typeof args.pattern === "string" ? cleanInlineText(args.pattern) : "";
    const target = pattern
      ? path ? `${JSON.stringify(pattern)}  in ${path}` : JSON.stringify(pattern)
      : path;
    return { verb: "Searching", doneVerb: "Searched", target };
  }
  if (kind === "find") {
    const pattern = typeof args.pattern === "string" ? cleanInlineText(args.pattern) : "";
    const target = pattern
      ? path ? `${JSON.stringify(pattern)}  in ${path}` : JSON.stringify(pattern)
      : path;
    return { verb: "Finding files", doneVerb: "Found files", target };
  }
  return { verb: "Listing", doneVerb: "Listed", target: path || "." };
}

function formatExploreCount(kind: ExploreToolKind, itemCount: number, hasGrepContext: boolean): string {
  if (kind === "grep") {
    const unit = hasGrepContext
      ? (itemCount === 1 ? "line" : "lines")
      : (itemCount === 1 ? "match" : "matches");
    return `${itemCount} ${unit}`;
  }
  if (kind === "find") {
    return `${itemCount} ${itemCount === 1 ? "file" : "files"}`;
  }
  return `${itemCount} ${itemCount === 1 ? "entry" : "entries"}`;
}

function buildExploreRenderer(kind: ExploreToolKind): ToolRenderers {
  return {
    renderShell: "self",
    renderCall(args, theme, context) {
      const state = context.state as unknown as DiscoveryState;
      const argRecord = (args ?? {}) as Record<string, unknown>;
      state.args = argRecord;
      const { verb, doneVerb, target } = formatExploreTarget(kind, argRecord);
      const component = updatePadded(state.callComponent ?? context.lastComponent, context.outputPad, (inner) => {
        const paint = agPaint(theme);
        const status: ToolStatus = state.settledStatus ?? (context.executionStarted ? "running" : "pending");
        const activeVerb = status === "running" || status === "pending" ? verb : doneVerb;
        return [
          agHeading({
            paint,
            status,
            verb: activeVerb,
            target,
            meta: state.summaryMeta,
            width: inner,
            targetIsPath: kind === "ls",
          }),
        ];
      });
      state.callComponent = component;
      return component;
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      const state = context.state as unknown as DiscoveryState;
      const text = extractResultText(result?.content as Array<{ type: string; text?: string }> | undefined);
      const args = ((context as { args?: Record<string, unknown> }).args ?? state.args ?? {});
      const parsed = parseExploreOutput(kind, text, result?.details, args);
      const status = resolveExploreCallStatus(
        { isPartial, isError: context.isError, executionStarted: context.executionStarted },
        { distinguishPending: true },
      );

      state.settledStatus = status;
      if (status === "completed") {
        if (parsed.emptySentinel) {
          state.summaryMeta = kind === "grep" ? "no matches" : kind === "find" ? "no files" : "empty";
        } else {
          state.summaryMeta = formatExploreCount(kind, parsed.itemCount, parsed.hasGrepContext);
        }
      } else {
        state.summaryMeta = undefined;
      }
      state.callComponent?.invalidate();

      return updatePadded(context.lastComponent, context.outputPad, (inner) => {
        const paint = agPaint(theme);
        const rail = agRail(paint, inner);
        const bodyRoom = Math.max(1, inner - agRailWidth(inner));

        if (status === "failed" || status === "interrupted" || status === "timed_out") {
          const errLines = cleanTerminalText(text).split("\n").filter((l) => l.trim().length > 0);
          const color = status === "failed" ? "error" : "warning";
          if (!expanded) {
            const first = errLines[0] ?? "(error details unavailable)";
            return [fitText(`${rail}${paint.fg(color, cleanInlineText(first))}`, inner, { ellipsis: "…" })];
          }
          return wrapExpandedLines(errLines, bodyRoom, (chunk) =>
            fitText(`${rail}${paint.fg(color, chunk)}`, inner, { ellipsis: "…" }),
          );
        }

        if (!expanded) {
          const out: string[] = [];
          if (!state.callComponent) {
            const summary = parsed.emptySentinel ?? formatExploreCount(kind, parsed.itemCount, parsed.hasGrepContext);
            out.push(fitText(`${rail}${paint.fg("muted", summary)}`, inner, { ellipsis: "…" }));
          }
          for (const notice of parsed.notices) {
            out.push(fitText(`${rail}${paint.fg("warning", notice)}`, inner, { ellipsis: "…" }));
          }
          return out;
        }

        const out = wrapExpandedLines(parsed.bodyLines, bodyRoom, (segment) =>
          fitText(`${rail}${paint.fg("toolOutput", segment)}`, inner, { ellipsis: "…" }),
        );
        for (const notice of parsed.notices) {
          out.push(fitText(`${rail}${paint.fg("warning", notice)}`, inner, { ellipsis: "…" }));
        }
        if (out.length === 0 && parsed.emptySentinel) {
          out.push(fitText(`${rail}${paint.fg("dim", parsed.emptySentinel)}`, inner, { ellipsis: "…" }));
        }
        return out;
      });
    },
  };
}

function buildPowershellRenderer(getKeys: () => KeybindingsManager | undefined): ToolRenderers {
  return {
    renderShell: "self",
    renderCall(args, theme, context) {
      const state = context.state as unknown as DiscoveryState;
      const command = typeof (args as { command?: unknown })?.command === "string"
        ? cleanInlineText((args as { command: string }).command.split(/\r?\n/)[0] ?? "")
        : "";
      const component = updatePadded(state.callComponent ?? context.lastComponent, context.outputPad, (inner) => {
        const paint = agPaint(theme);
        const status: ToolStatus = state.settledStatus ?? (context.executionStarted ? "running" : "pending");
        const verb = status === "running" || status === "pending"
          ? "Running PowerShell"
          : status === "failed"
            ? "Failed PowerShell"
            : status === "interrupted"
              ? "Interrupted PowerShell"
              : status === "timed_out"
                ? "Timed out PowerShell"
                : "Ran PowerShell";
        const styledCmd = highlightPowershellCommand(command, paint.noColor);
        return [
          agHeading({
            paint,
            status,
            verb,
            target: styledCmd,
            meta: state.summaryMeta,
            width: inner,
            targetAlreadyStyled: !paint.noColor,
          }),
        ];
      });
      state.callComponent = component;
      return component;
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      const state = context.state as unknown as DiscoveryState;
      const content = result?.content as Array<{ type: string; text?: string }> | undefined;
      const details = result?.details as { fullOutputPath?: string; fullOutputError?: string } | undefined;
      const rawText = extractResultText(content);
      if (!isPartial) clearShellStream(state);
      const stream = isPartial ? state : undefined;
      const parsed = parseBashOutput(rawText, details?.fullOutputPath, details?.fullOutputError, stream);

      let status: ToolStatus = isPartial ? "running" : "completed";
      if (!isPartial && context.isError) {
        status = content ? bashFailureStatus(content) : "failed";
      }
      state.settledStatus = status;
      state.summaryMeta = status === "failed" && parsed.exitCode !== undefined ? `exit ${parsed.exitCode}` : undefined;
      state.callComponent?.invalidate();

      const expandKeys = hostKeybindingHints(context as Partial<HostKeybindingHints>, getKeys()).keyText("app.tools.expand");
      return updatePadded(context.lastComponent, context.outputPad, (inner) => {
        const paint = agPaint(theme);
        const rail = agRail(paint, inner);
        const bodyRoom = Math.max(1, inner - agRailWidth(inner));
        if (parsed.lines.length === 0 && !parsed.fullOutputPath && !parsed.fullOutputError) {
          return isPartial ? [] : [fitText(`${rail}${paint.fg("dim", "(no output)")}`, inner, { ellipsis: "…" })];
        }
        const out: string[] = [];
        if (!expanded) {
          const hidden = Math.max(0, parsed.lines.length - 3);
          if (hidden > 0) out.push(agTruncationRow(theme, inner, hidden, hidden === 1 ? "line" : "lines", expandKeys));
          for (const line of parsed.lines.slice(-3)) {
            out.push(fitText(`${rail}${paint.fg("toolOutput", line)}`, inner, { ellipsis: "…" }));
          }
        } else {
          for (const row of expandedShellRows(stream, parsed.lines, inner, rail + paint.fg("toolOutput", "x"), (line) =>
            wrapTextWithAnsiFast(paint.fg("toolOutput", line), bodyRoom).map((chunk) =>
              fitText(`${rail}${chunk}`, inner, { ellipsis: "…" }),
            ),
          )) {
            out.push(row);
          }
        }
        appendBashFooterNotices(out, parsed, paint, inner, rail, bodyRoom);
        return out;
      });
    },
  };
}

export function registerAntigravityToolRenderers(
  pi: ExtensionAPI,
  getKeys: () => KeybindingsManager | undefined,
): void {
  if (typeof pi.registerToolRenderer !== "function") return;
  const grep = buildExploreRenderer("grep");
  const find = buildExploreRenderer("find");
  const ls = buildExploreRenderer("ls");
  const powershell = buildPowershellRenderer(getKeys);
  pi.registerToolRenderer((toolName, next) => {
    if (toolName === "grep") return grep;
    if (toolName === "find") return find;
    if (toolName === "ls") return ls;
    if (toolName === "powershell") return powershell;
    return next();
  });
}

function toPreviewStatus(status: CodemodeCall["status"]): PreviewStatus {
  if (status === "running") return "running";
  if (status === "ok") return "completed";
  if (status === "cancelled") return "cancelled";
  if (status === "error") return "failed";
  return "unknown";
}

function makeNestedExploreRenderer(kind: ExploreToolKind): NestedExtraRenderer {
  return {
    themeFingerprint: (theme: Theme) => getToolThemeFingerprint(theme, { syntax: false }),
    render(call: CodemodeCall, captured: ResultCapture | undefined, theme: Theme, width: number): string[] {
      const safeWidth = normalizeWidth(width);
      if (safeWidth === 0) return [];
      const paint = createToolPaint(theme);
      const { verb, doneVerb, target } = formatExploreTarget(kind, call.args);
      const status = toPreviewStatus(call.status);
      const rail = agRail(paint, safeWidth);
      if (!captured) {
        const head = agHeading({
          paint,
          status,
          verb: status === "running" || status === "pending" ? verb : doneVerb,
          target,
          width: safeWidth,
        });
        if (status === "running" || status === "pending") return [head];
        return [head, fitText(`${rail}${paint.fg("dim", "Raw result unavailable")}`, safeWidth, { ellipsis: "…" })];
      }
      const rawText = extractResultText(captured.result?.content);
      const parsed = parseExploreOutput(kind, rawText, captured.result?.details, call.args);
      const meta = status === "completed"
        ? parsed.emptySentinel
          ? (kind === "grep" ? "no matches" : "empty")
          : formatExploreCount(kind, parsed.itemCount, parsed.hasGrepContext)
        : "";
      const head = agHeading({
        paint,
        status,
        verb: status === "running" || status === "pending" ? verb : doneVerb,
        target,
        meta,
        width: safeWidth,
      });
      if (parsed.bodyLines.length === 0) return [head];
      const shown = parsed.bodyLines.slice(0, 5);
      const rows = shown.map((line) => fitText(`${rail}${paint.fg("toolOutput", cleanTerminalText(line))}`, safeWidth, { ellipsis: "…" }));
      const hidden = parsed.bodyLines.length - shown.length;
      if (hidden > 0) {
        rows.push(fitText(`${rail}${paint.fg("dim", `… +${hidden} more lines`)}`, safeWidth, { ellipsis: "…" }));
      }
      return [head, ...rows];
    },
  };
}

function makeNestedPowershellRenderer(): NestedExtraRenderer {
  return {
    themeFingerprint: (theme: Theme) => getToolThemeFingerprint(theme, { syntax: true }),
    render(call: CodemodeCall, captured: ResultCapture | undefined, theme: Theme, width: number): string[] {
      const safeWidth = normalizeWidth(width);
      if (safeWidth === 0) return [];
      const paint = createToolPaint(theme);
      const cmdRaw = typeof call.args.command === "string"
        ? cleanInlineText(call.args.command.split(/\r?\n/)[0] ?? "")
        : "";
      const status = toPreviewStatus(call.status);
      const styled = highlightPowershellCommand(cmdRaw, paint.noColor);
      const head = agHeading({
        paint,
        status,
        verb: status === "running" || status === "pending" ? "Running PowerShell" : "Ran PowerShell",
        target: styled,
        width: safeWidth,
        targetAlreadyStyled: !paint.noColor,
      });
      const rail = agRail(paint, safeWidth);
      if (!captured) {
        if (status === "running" || status === "pending") return [head];
        return [head, fitText(`${rail}${paint.fg("dim", "Raw result unavailable")}`, safeWidth, { ellipsis: "…" })];
      }
      const details = captured.result?.details as { fullOutputPath?: string; fullOutputError?: string } | undefined;
      const parsed = parseBashOutput(
        extractResultText(captured.result?.content),
        details?.fullOutputPath,
        details?.fullOutputError,
      );
      if (parsed.lines.length === 0 && !parsed.fullOutputPath && !parsed.fullOutputError) return [head];
      const shown = parsed.lines.slice(-5);
      const rows = shown.map((line) => fitText(`${rail}${paint.fg("toolOutput", line)}`, safeWidth, { ellipsis: "…" }));
      const hidden = parsed.lines.length - shown.length;
      if (hidden > 0) {
        rows.unshift(fitText(`${rail}${paint.fg("dim", `… +${hidden} more lines`)}`, safeWidth, { ellipsis: "…" }));
      }
      appendBashFooterNotices(rows, parsed, paint, safeWidth, rail, Math.max(1, safeWidth - agRailWidth(safeWidth)));
      return [head, ...rows];
    },
  };
}

export function createAntigravityNestedExtraRenderers(): ReadonlyMap<string, NestedExtraRenderer> {
  return new Map<string, NestedExtraRenderer>([
    ["grep", makeNestedExploreRenderer("grep")],
    ["find", makeNestedExploreRenderer("find")],
    ["ls", makeNestedExploreRenderer("ls")],
    ["powershell", makeNestedPowershellRenderer()],
  ]);
}
