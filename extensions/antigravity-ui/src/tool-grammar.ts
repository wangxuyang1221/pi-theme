import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { middleEllipsis } from "../../../shared/ui/layout.js";
import type { PreviewStatus, ToolPaint } from "../../../shared/ui/mcp-tool-preview.js";
import type { ToolStatus } from "../../../shared/ui/tool-status.js";
import { renderKeyHint } from "./hints.js";
import { agPaint, fitText, type AgPainter } from "./palette.js";

export type AgToolStatus = ToolStatus | PreviewStatus | "partial";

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
  switch (status) {
    case "pending":
      return paint.fg("dim", "▹");
    case "running":
      return paint.fg("accent", "▸");
    case "completed":
      return paint.fg("success", "▸");
    case "partial":
      return paint.fg("warning", "▸");
    case "failed":
      return paint.fg("error", "✕");
    case "interrupted":
    case "timed_out":
    case "cancelled":
      return paint.fg("warning", "⊘");
    case "unknown":
      return paint.fg("warning", "▸");
  }
}

export function agRail(paint: AgPainter | ToolPaint, width: number, depth = 0): string {
  if (width < 8) return "  ";
  const indent = depth > 0 ? "  ".repeat(Math.min(depth, 5)) : "";
  return `  ${paint.fg("borderMuted", "│")} ${indent}`;
}

export function agRailWidth(width: number, depth = 0): number {
  if (width < 8) return 2;
  return 4 + Math.min(depth, 5) * 2;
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
  const headW = visibleWidth(head);

  if (!target && !meta) {
    return fitText(head, width, { ellipsis: "…" });
  }

  const metaSegment = meta ? `  ${paint.fg("dim", "· ")}${paint.fg("dim", meta)}` : "";
  const fullTarget = target ? (targetAlreadyStyled ? target : paint.fg("text", target)) : "";

  const full = `${head}${target ? `  ${fullTarget}` : ""}${metaSegment}`;
  if (visibleWidth(full) <= width) return full;

  if (target) {
    const roomWithMeta = width - headW - 2 - visibleWidth(metaSegment);
    if (roomWithMeta >= 14) {
      const shrunk = targetIsPath && !targetAlreadyStyled
        ? paint.fg("text", middleEllipsis(target, roomWithMeta))
        : fitText(fullTarget, roomWithMeta, { ellipsis: "…" });
      const candidate = `${head}  ${shrunk}${metaSegment}`;
      if (visibleWidth(candidate) <= width) return candidate;
    }

    const roomWithoutMeta = width - headW - 2;
    if (roomWithoutMeta >= 6) {
      const shrunk = targetIsPath && !targetAlreadyStyled
        ? paint.fg("text", middleEllipsis(target, roomWithoutMeta))
        : fitText(fullTarget, roomWithoutMeta, { ellipsis: "…" });
      return fitText(`${head}  ${shrunk}`, width, { ellipsis: "…" });
    }
  }

  return fitText(full, width, { ellipsis: "…" });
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
  if (visibleWidth(full) <= width) return full;
  return fitText(`${rail}${countText}`, width, { ellipsis: "…" });
}
