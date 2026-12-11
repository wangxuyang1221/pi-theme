import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { inline } from "./codemode-data.js";
import type { CodemodeCall, CodemodeRow } from "./codemode-model.js";
import { fitToWidth } from "./layout.js";
import {
  createToolPaint,
  formatCompactRemoteArgs,
  formatModelCost,
  parseRemoteIdentity,
  resolveCodemodeCallPreviewStatus,
  type PreviewStatus,
  type ScriptHeading,
  type ToolPresentationSkin,
} from "./mcp-tool-preview.js";
import { redactDisplayText } from "./sanitize.js";
import { previewVisualLines } from "./tool-preview-lines.js";

export type ChildRenderer = (call: CodemodeCall, width: number, theme: Theme) => string[];
export type CodemodeTreeSection = "full" | "header" | "body" | "call_title";

const MAX_EXPANDED_NODES = 24;
const MAX_EXPANDED_TREE_LINES = 120;
const MIN_EXPANDED_CHILD_LINES = 8;
const MAX_EXPANDED_CHILD_LINES = 40;

const OUTPUT_HEADER_RE = /^Script (?:completed|failed)\nWall time [^\n]+\n(?:\n)?Output:\n/u;
const redactedOutputCache = new WeakMap<CodemodeRow, { revision: number; skinnedTrimmed?: string; unskinnedPayload?: string }>();

function getMemoizedSkinnedPayload(row: CodemodeRow): string {
  let entry = redactedOutputCache.get(row);
  if (!entry || entry.revision !== row.revision) {
    entry = { revision: row.revision };
    redactedOutputCache.set(row, entry);
  }
  if (entry.skinnedTrimmed !== undefined) return entry.skinnedTrimmed;
  let payload = row.output.replace(OUTPUT_HEADER_RE, "");
  if (row.outputPath) {
    const tailA = `\n\n[Full output: ${row.outputPath} (read with offset/limit)]`;
    const tailB = `\n\n[Full output: ${row.outputPath} (read it with offset/limit)]`;
    if (payload.endsWith(tailA)) payload = payload.slice(0, -tailA.length);
    else if (payload.endsWith(tailB)) payload = payload.slice(0, -tailB.length);
  }
  const trimmed = redactDisplayText(payload.trim());
  entry.skinnedTrimmed = trimmed;
  return trimmed;
}

function getMemoizedUnskinnedPayload(row: CodemodeRow): string {
  let entry = redactedOutputCache.get(row);
  if (!entry || entry.revision !== row.revision) {
    entry = { revision: row.revision };
    redactedOutputCache.set(row, entry);
  }
  if (entry.unskinnedPayload !== undefined) return entry.unskinnedPayload;
  const payload = redactDisplayText(row.output.replace(OUTPUT_HEADER_RE, ""));
  entry.unskinnedPayload = payload;
  return payload;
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

export const callLabel = (call: CodemodeCall): string => {
  if (call.model) {
    return `Model ${call.name} ${inline(call.args.path ?? call.args.command ?? call.args.preview ?? "", 1024)}`.trim();
  }
  const remote = parseRemoteIdentity(call.name);
  if (remote) {
    const compact = formatCompactRemoteArgs(call.args, 64);
    return compact ? `${remote.label}(${compact})` : `${remote.label}()`;
  }
  return `${call.name} ${inline(call.args.path ?? call.args.command ?? call.args.preview ?? "", 1024)}`.trim();
};

export const duration = (ms?: number): string => (ms === undefined ? "" : `${(ms / 1000).toFixed(1)}s`);
export const statusColor = (status: string): "muted" | "warning" | "error" =>
  status === "error" || status === "failed"
    ? "error"
    : ["running", "pending", "cancelled", "unknown", "interrupted", "timed_out"].includes(status)
      ? "warning"
      : "muted";

const scriptLabels = {
  pending: "Preparing",
  running: "Running",
  completed: "Script completed",
  failed: "Script failed",
  interrupted: "Interrupted",
  timed_out: "Timed out",
  unknown: "Status unavailable",
};

/** Visits visible children only; siblings keep start order, descendants stay with their parent. */
export function treeCalls(row: CodemodeRow, limit: number): CodemodeCall[] {
  const output: CodemodeCall[] = [];
  const stack = [{ items: row.children.get(row.id) ?? [], index: 0 }];
  while (stack.length && output.length < limit) {
    const top = stack.at(-1)!;
    const call = top.items[top.index++];
    if (!call) {
      stack.pop();
      continue;
    }
    output.push(call);
    const children = row.children.get(call.id);
    if (children?.length) stack.push({ items: children, index: 0 });
  }
  return output;
}

function buildScriptHeading(row: CodemodeRow): ScriptHeading {
  let totalCost = 0;
  for (const call of row.calls) {
    if (typeof call.cost === "number" && Number.isFinite(call.cost) && call.cost > 0) {
      totalCost += call.cost;
    }
  }
  return {
    status: row.status,
    durationMs: row.durationMs,
    totalCalls: row.calls.length,
    okCount: row.counts.ok,
    runningCount: row.counts.running,
    errorCount: row.counts.error,
    cancelledCount: row.counts.cancelled,
    unknownCount: row.counts.unknown,
    incomplete: row.incomplete,
    hasFailures: row.failures.size > 0 || row.incomplete || row.counts.unknown > 0,
    totalCost: totalCost > 0 ? totalCost : undefined,
  };
}

export interface RenderCodemodeTreeOptions {
  theme: Theme;
  width: number;
  expanded: boolean;
  child?: ChildRenderer;
  expandHint?: string;
  skin?: ToolPresentationSkin;
  section?: CodemodeTreeSection;
  resolveCallStatus?: (call: CodemodeCall) => PreviewStatus;
}

function renderSkinnedCodemodeTree(
  row: CodemodeRow,
  skin: ToolPresentationSkin,
  options: RenderCodemodeTreeOptions,
): string[] {
  const { theme, width, expanded, child, section = "full" } = options;
  if (width <= 0) return [];
  const paint = createToolPaint(theme);
  const headingModel = buildScriptHeading(row);
  const lines: string[] = [];

  if (section === "full" || section === "header" || section === "call_title") {
    lines.push(skin.scriptHeading(headingModel, paint, width, section === "call_title"));
    if (section === "header" || section === "call_title") {
      return lines.map((line) => fitToWidth(line, width, { ellipsis: "…" }));
    }
  }

  lines.push(skin.scriptSummary(headingModel, paint, width));

  const visible = treeCalls(row, expanded ? MAX_EXPANDED_NODES : 5);
  const perChildCap = Math.min(
    MAX_EXPANDED_CHILD_LINES,
    Math.max(MIN_EXPANDED_CHILD_LINES, Math.floor(MAX_EXPANDED_TREE_LINES / Math.max(1, visible.length))),
  );
  // Reserve 1 heading line per visible node before allocating per-child expanded bodies.
  let extraBudget = Math.max(0, MAX_EXPANDED_TREE_LINES - visible.length);

  for (const [index, call] of visible.entries()) {
    const isLast = index === visible.length - 1 && visible.length === row.calls.length;
    if (expanded && child) {
      const prefix = skin.formatCodemodeChildPrefix(call.depth, isLast, paint);
      const prefixWidth = visibleWidth(prefix.first);
      const contentWidth = Math.max(1, width - prefixWidth);
      const body = child(call, contentWidth, theme);
      if (body.length > 0) {
        const allowance = Math.min(perChildCap, 1 + extraBudget);
        const shown = body.slice(0, Math.max(1, allowance));
        extraBudget -= Math.max(0, shown.length - 1);
        for (const [n, text] of shown.entries()) {
          lines.push((n === 0 ? prefix.first : prefix.cont) + text);
        }
        continue;
      }
    }
    const callStatus = options.resolveCallStatus
      ? options.resolveCallStatus(call)
      : resolveCodemodeCallPreviewStatus(call);
    lines.push(skin.formatCodemodeCallLine(call, callLabel(call), isLast, paint, width, callStatus));
  }

  if (row.calls.length > visible.length) {
    const hidden = row.calls.length - visible.length;
    const text = `… ${hidden} more ${hidden === 1 ? "call" : "calls"}${options.expandHint ? ` · ${options.expandHint}` : ""}`;
    lines.push(skin.formatCodemodeNotice("dim", text, paint, width));
  }

  let shownErrors = 0;
  for (const call of row.failures.values()) {
    if (shownErrors++ === 3) break;
    const detail = redactDisplayText(inline(call.error ?? call.status));
    lines.push(
      skin.formatCodemodeNotice(
        call.status === "cancelled" ? "warning" : "error",
        `! ${callLabel(call)} · ${detail}`,
        paint,
        width,
      ),
    );
  }
  if (row.failures.size > 3) {
    lines.push(
      skin.formatCodemodeNotice(
        "warning",
        `! ${row.failures.size - 3} more failed/cancelled calls · /inspect`,
        paint,
        width,
      ),
    );
  }
  if (row.incomplete) {
    lines.push(
      skin.formatCodemodeNotice(
        "warning",
        row.evicted
          ? "! UI history evicted; details unavailable"
          : "! Incomplete metadata; counts are a lower bound",
        paint,
        width,
      ),
    );
  }
  if (expanded && row.restored) {
    lines.push(
      skin.formatCodemodeNotice(
        "dim",
        "History contains metadata only; raw child results unavailable",
        paint,
        width,
      ),
    );
  }
  if (["failed", "interrupted", "timed_out"].includes(row.status)) {
    const marker = row.output.lastIndexOf("Script error:\n");
    const diagnostic = marker >= 0 ? row.output.slice(marker + 14) : row.output;
    lines.push(
      skin.formatCodemodeNotice(
        row.status === "failed" ? "error" : "warning",
        `! ${redactDisplayText(inline(diagnostic)) || scriptLabels[row.status]}`,
        paint,
        width,
      ),
    );
  }

  const outFrame = skin.formatCodemodeOutputHeader(paint, width);
  lines.push(outFrame.header);

  const trimmedPayload = getMemoizedSkinnedPayload(row);
  const outWidth = Math.max(1, width - outFrame.lineIndent.length);
  if (!trimmedPayload) {
    lines.push(`${outFrame.lineIndent}${paint.fg("dim", row.status === "running" ? "Waiting for script output…" : "(No output)")}`);
  } else {
    const preview = previewVisualLines(trimmedPayload, outWidth, expanded ? 32 : 2);
    for (const line of preview.lines) {
      lines.push(`${outFrame.lineIndent}${paint.fg("toolOutput", line)}`);
    }
    if (preview.hiddenRows > 0 || preview.scanLimited || row.output.length >= 65536) {
      lines.push(`${outFrame.lineIndent}${paint.fg("dim", "… Preview limited · /inspect for captured output")}`);
    }
  }
  if (row.outputPath) {
    lines.push(skin.formatCodemodeNotice("warning", `Full output: ${inline(row.outputPath, 2048)}`, paint, width));
  }
  if (expanded) {
    lines.push(skin.formatCodemodeNotice("dim", "/inspect · Calls / Script / Output", paint, width));
  }

  return lines.map((line) => fitToWidth(line, width, { ellipsis: "…" }));
}

export function renderCodemodeTree(row: CodemodeRow, options: RenderCodemodeTreeOptions): string[] {
  if (options.skin) {
    return renderSkinnedCodemodeTree(row, options.skin, options);
  }
  const { theme, width, expanded, child, section = "full" } = options;
  if (width <= 0) return [];
  const warning = row.failures.size > 0 || row.incomplete || row.counts.unknown > 0;
  const color = row.status === "completed" && warning ? "warning" : statusColor(row.status);
  const lines: string[] = [];

  if (section === "full" || section === "header" || section === "call_title") {
    const label = section === "call_title"
      ? `${expanded ? "▾" : "▸"} Codemode`
      : `${expanded ? "▾" : "▸"} Codemode · ${scriptLabels[row.status]}${row.durationMs === undefined ? "" : ` · ${duration(row.durationMs)}`}`;
    lines.push(theme.fg(section === "call_title" ? "toolTitle" : color, theme.bold(label)));
    if (section === "header" || section === "call_title") {
      return lines.map((line) => fitToWidth(line, width, { ellipsis: "…" }));
    }
  }

  const totalCost = row.calls.reduce((sum, c) => sum + (c.cost ?? 0), 0);
  const costSuffix = totalCost > 0 ? ` · ${formatModelCost(totalCost)}` : "";
  lines.push(
    theme.fg(
      "dim",
      `  ${row.calls.length}${row.incomplete ? "+" : ""} calls · ${row.counts.ok} completed · ${row.counts.running} running · ${row.counts.error} failed${row.counts.cancelled ? ` · ${row.counts.cancelled} cancelled` : ""}${row.counts.unknown ? ` · ${row.counts.unknown} unknown` : ""}${costSuffix}`,
    ),
  );
  const visible = treeCalls(row, expanded ? 1024 : 5);
  for (const [index, call] of visible.entries()) {
    const indent = "  " + "  ".repeat(Math.min(call.depth, 6));
    const branch = `${indent}${index === visible.length - 1 && visible.length === row.calls.length ? "└─" : "├─"} `;
    const contentWidth = Math.max(1, width - visibleWidth(branch));
    const body = expanded && child ? child(call, contentWidth, theme) : [];
    if (body.length) {
      for (const [n, text] of body.entries()) {
        lines.push((n === 0 ? branch : " ".repeat(visibleWidth(branch))) + text);
      }
    } else {
      const costPart = call.cost ? ` · ${formatModelCost(call.cost)}` : "";
      lines.push(
        theme.fg(
          statusColor(call.status),
          `${branch}${callLabel(call)} · ${call.status}${call.durationMs === undefined ? "" : ` · ${duration(call.durationMs)}`}${costPart}`,
        ),
      );
    }
  }
  if (row.calls.length > visible.length) {
    lines.push(theme.fg("dim", `  … ${row.calls.length - visible.length} more calls${options.expandHint ? ` · ${options.expandHint}` : ""}`));
  }
  let shownErrors = 0;
  for (const call of row.failures.values()) {
    if (shownErrors++ === 3) break;
    lines.push(theme.fg(statusColor(call.status), `  ! ${callLabel(call)} · ${redactDisplayText(inline(call.error ?? call.status))}`));
  }
  if (row.failures.size > 3) {
    lines.push(theme.fg("warning", `  ! ${row.failures.size - 3} more failed/cancelled calls · /inspect`));
  }
  if (row.incomplete) {
    lines.push(
      theme.fg(
        "warning",
        row.evicted ? "  ! UI history evicted; details unavailable" : "  ! Incomplete metadata; counts are a lower bound",
      ),
    );
  }
  if (expanded && row.restored) {
    lines.push(theme.fg("dim", "  History contains metadata only; raw child results unavailable"));
  }
  if (["failed", "interrupted", "timed_out"].includes(row.status)) {
    const marker = row.output.lastIndexOf("Script error:\n");
    const diagnostic = marker >= 0 ? row.output.slice(marker + 14) : row.output;
    lines.push(theme.fg(color, `  ! ${redactDisplayText(inline(diagnostic)) || scriptLabels[row.status]}`));
  }
  lines.push(theme.fg("dim", "  Output to model"));
  const payload = getMemoizedUnskinnedPayload(row);
  // Preview extraction stops at the visible budget, rather than splitting every line.
  const limit = expanded ? 16 : 2;
  let offset = 0;
  let shown = 0;
  while (offset < payload.length && shown < limit) {
    const end = payload.indexOf("\n", offset);
    const stop = end < 0 ? payload.length : end;
    const clipped = stop - offset > 2048;
    const line = payload.slice(offset, Math.min(stop, offset + 2048));
    offset = end < 0 ? payload.length : end + 1;
    if (!line.trim()) continue;
    lines.push(`    ${line}${clipped ? "…" : ""}`);
    shown++;
  }
  if (!shown) {
    lines.push(theme.fg("dim", `    ${row.status === "running" ? "Waiting for script output…" : "(No output)"}`));
  }
  if (offset < payload.length || row.output.length >= 65536) {
    lines.push(theme.fg("dim", "    … Preview limited · /inspect for captured output"));
  }
  if (row.outputPath) {
    lines.push(theme.fg("dim", `  Full output: ${inline(row.outputPath, 2048)}`));
  }
  if (expanded) {
    lines.push(theme.fg("dim", "  /inspect · Calls / Script / Output"));
  }
  return lines.map((line) => fitToWidth(line, width, { ellipsis: "…" }));
}

export type InspectorTab = "Calls" | "Script" | "Output";
export interface InspectorState { tab: InspectorTab; selected: number; scroll: number; selectedId?: string }

/** Already-prepared detail lines are supplied by the bounded presentation cache. */
export function renderInspector(
  row: CodemodeRow,
  state: InspectorState,
  theme: Theme,
  width: number,
  height: number,
  detail: readonly string[],
  footer: readonly [string, string] = ["Tab: view · ↑↓: call · PgUp/PgDn: scroll", "Esc: close"],
): string[] {
  const fit = (line: string) => fitToWidth(line, width, { ellipsis: "…" });
  const lines = [
    theme.bold(`Codemode inspector · ${scriptLabels[row.status]}`),
    (["Calls", "Script", "Output"] as const).map((tab) => (tab === state.tab ? `[${tab}]` : tab)).join("  "),
  ];
  const bodyHeight = Math.max(1, height - 4);
  const offset = Math.min(state.scroll, Math.max(0, detail.length - bodyHeight));
  const body = detail.slice(offset, offset + bodyHeight);
  if (state.tab === "Calls" && width >= 90) {
    const leftWidth = Math.floor(width * 0.4);
    const start = Math.max(0, state.selected - bodyHeight + 1);
    for (let i = 0; i < Math.max(body.length, Math.min(bodyHeight, row.calls.length - start)); i++) {
      const call = row.calls[start + i];
      const left = fitToWidth(
        call ? `${start + i === state.selected ? ">" : " "} ${callLabel(call)} · ${call.status}` : "",
        leftWidth,
        { ellipsis: "…" },
      );
      lines.push(left + " ".repeat(Math.max(0, leftWidth - visibleWidth(left))) + " │ " + (body[i] ?? ""));
    }
  } else {
    lines.push(...body);
  }
  lines.push(theme.fg("dim", footer[0]), theme.fg("dim", footer[1]));
  return lines.slice(0, Math.max(0, height)).map(fit);
}

export function wrapDetail(lines: readonly string[], width: number): string[] {
  const safeWidth = Math.max(1, width);
  const out: string[] = [];
  for (const line of lines) {
    if (line.length === 0) {
      out.push("");
    } else if (fitsSingleLineAscii(line, safeWidth)) {
      out.push(line);
    } else {
      for (const wrapped of wrapTextWithAnsi(line, safeWidth)) out.push(wrapped);
    }
  }
  return out;
}
