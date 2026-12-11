import type { Theme } from "@earendil-works/pi-coding-agent";
import { measureVisibleWidth, middleEllipsis } from "../../../shared/ui/layout.js";
import type { PreviewStatus, ToolPaint } from "../../../shared/ui/mcp-tool-preview.js";
import type { ToolStatus } from "../../../shared/ui/tool-status.js";
import { renderKeyHint } from "./hints.js";
import { ELLIPSIS_OPT, agPaint, fitTextNoColor, type AgPainter } from "./palette.js";

export type AgToolStatus = ToolStatus | PreviewStatus | "partial";

const RAIL_INDENTS = ["", "  ", "    ", "      ", "        ", "          "] as const;
const NO_COLOR_RAILS = [
  "  │ ",
  "  │   ",
  "  │     ",
  "  │       ",
  "  │         ",
  "  │           ",
] as const;

/**
 * Unified Antigravity status markers:
 * - pending: `▹` (dim)
 * - running: `▸` (accent)
 * - completed: `▸` (success)
 * - partial (completed parent with child failures): `▸` (warning)
 * - failed: `✕` (error)
 * - interrupted / timed_out / cancelled: `⊘` (warning)
 * - unknown: `▸` (warning)
 */
export function agToolMarker(paint: AgPainter | ToolPaint, status: AgToolStatus): string {
  if (paint.noColor) {
    switch (status) {
      case "pending":
        return "▹";
      case "failed":
        return "✕";
      case "interrupted":
      case "timed_out":
      case "cancelled":
        return "⊘";
      default:
        return "▸";
    }
  }
  switch (status) {
    case "pending":
      return paint.fg("dim", "▹");
    case "running":
      return paint.fg("accent", "▸");
    case "completed":
      return paint.fg("success", "▸");
    case "partial":
    case "unknown":
      return paint.fg("warning", "▸");
    case "failed":
      return paint.fg("error", "✕");
    case "interrupted":
    case "timed_out":
    case "cancelled":
      return paint.fg("warning", "⊘");
  }
}

export function agRail(paint: AgPainter | ToolPaint, width: number, depth = 0): string {
  if (width < 8) return "  ";
  const clamped = depth <= 0 ? 0 : depth > 5 ? 5 : depth;
  if (paint.noColor) return NO_COLOR_RAILS[clamped]!;
  return `  ${paint.fg("borderMuted", "│")} ${RAIL_INDENTS[clamped]!}`;
}

export function agRailWidth(width: number, depth = 0): number {
  if (width < 8) return 2;
  return 4 + (depth <= 0 ? 0 : depth > 5 ? 5 : depth) * 2;
}

export function agHeading(options: {
  readonly paint: AgPainter | ToolPaint;
  readonly status: AgToolStatus;
  readonly verb: string;
  readonly target?: string;
  readonly meta?: string;
  readonly width: number;
  readonly targetIsPath?: boolean;
  readonly targetAlreadyStyled?: boolean;
}): string {
  const { paint, status, verb, target = "", meta = "", width, targetIsPath = false, targetAlreadyStyled = false } = options;
  if (width <= 0) return "";
  const marker = agToolMarker(paint, status);
  const verbStyled = paint.bold(paint.fg("toolTitle", verb));
  const head = `${marker} ${verbStyled}`;

  if (!target && !meta) {
    return fitTextNoColor(head, width, paint.noColor, ELLIPSIS_OPT);
  }

  const metaSegment = meta ? `  ${paint.fg("dim", "· ")}${paint.fg("dim", meta)}` : "";
  const fullTarget = target ? (targetAlreadyStyled ? target : paint.fg("text", target)) : "";

  const full = `${head}${target ? `  ${fullTarget}` : ""}${metaSegment}`;
  if (measureVisibleWidth(full) <= width) return full;

  if (target) {
    const headW = measureVisibleWidth(head);
    const metaW = metaSegment ? measureVisibleWidth(metaSegment) : 0;
    const roomWithMeta = width - headW - 2 - metaW;
    if (roomWithMeta >= 14) {
      const shrunk = targetIsPath && !targetAlreadyStyled
        ? paint.fg("text", middleEllipsis(target, roomWithMeta))
        : fitTextNoColor(fullTarget, roomWithMeta, paint.noColor, ELLIPSIS_OPT);
      const candidate = `${head}  ${shrunk}${metaSegment}`;
      if (measureVisibleWidth(candidate) <= width) return candidate;
    }

    const roomWithoutMeta = width - headW - 2;
    if (roomWithoutMeta >= 6) {
      const shrunk = targetIsPath && !targetAlreadyStyled
        ? paint.fg("text", middleEllipsis(target, roomWithoutMeta))
        : fitTextNoColor(fullTarget, roomWithoutMeta, paint.noColor, ELLIPSIS_OPT);
      return fitTextNoColor(`${head}  ${shrunk}`, width, paint.noColor, ELLIPSIS_OPT);
    }
  }

  return fitTextNoColor(full, width, paint.noColor, ELLIPSIS_OPT);
}

export function agTruncationRow(
  theme: Theme,
  width: number,
  hiddenCount: number,
  unit: string,
  expandKeys: string,
): string {
  const paint = agPaint(theme);
  const rail = agRail(paint, width);
  const countText = paint.fg("dim", `… +${hiddenCount} ${unit}`);
  const hint = expandKeys ? `${paint.fg("dim", " · ")}${renderKeyHint(paint, expandKeys, "Expand")}` : "";
  const full = `${rail}${countText}${hint}`;
  if (measureVisibleWidth(full) <= width) return full;
  return fitTextNoColor(`${rail}${countText}`, width, paint.noColor, ELLIPSIS_OPT);
}
