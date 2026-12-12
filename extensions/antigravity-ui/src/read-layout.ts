import { basename } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { readHead, splitReadSource } from "../../../shared/ui/read-source.js";
import { cleanInlineText, cleanTerminalText } from "../../../shared/ui/explore-output.js";
import { middleEllipsis, normalizeWidth } from "../../../shared/ui/layout.js";
import type { ReadMember } from "../../../shared/ui/read-groups.js";
import { getToolThemeFingerprint } from "../../../shared/ui/theme-fingerprint.js";
import { fileFailureStatus, type ToolStatus } from "../../../shared/ui/tool-status.js";
import { agPaint, fitText } from "./palette.js";
import { agHeading, agRail, agRailWidth, agTruncationRow } from "./tool-grammar.js";

const EXPANDED_LINE_LIMIT = 40;
const COLLAPSED_BATCH_LINES = 3;

function groupStatus(members: readonly ReadMember[]): ToolStatus {
  if (members.some((m) => m.status === "running")) return "running";
  if (members.some((m) => m.status === "pending")) return "pending";
  let hasInterrupted = false;
  for (const m of members) {
    if (m.status === "failed") {
      if (fileFailureStatus(m.content) === "interrupted") hasInterrupted = true;
      else return "failed";
    }
  }
  return hasInterrupted ? "interrupted" : "completed";
}

function isSimpleRead(member: ReadMember): boolean {
  if (member.status !== "completed") return false;
  if (member.offset !== undefined || member.limit !== undefined) return false;
  if (member.details?.truncation?.truncated) return false;
  if ((member.details as { imageUnsupportedByModel?: boolean } | undefined)?.imageUnsupportedByModel) return false;
  if (member.content?.some((item) => item.type === "image")) return false;
  return true;
}

function disambiguatedNames(members: readonly ReadMember[]): string[] {
  const counts = new Map<string, number>();
  for (const m of members) {
    const base = basename(m.path || m.fullPath || "file");
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return members.map((m) => {
    const raw = cleanInlineText(m.path || m.fullPath || "file");
    const base = basename(raw);
    return (counts.get(base) ?? 0) > 1 ? raw : base;
  });
}

function formatLineRange(member: ReadMember): string {
  if (member.offset === undefined && member.limit === undefined) return "";
  const start = member.offset ?? 1;
  if (member.limit !== undefined) return `L${start}–${start + member.limit - 1}`;
  return `L${start}+`;
}

export function renderAntigravityReadGroup(
  member: ReadMember,
  expanded: boolean,
  theme: Theme,
  width: number,
  expandKeys: string,
): string[] {
  const members = member.group.members;
  if (members[0] !== member) return [];
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0) return [];

  const cacheKey = [
    "ag-read",
    member.cache.identity(member.group),
    member.group.version,
    members.map((m) => `${m.id}:${m.status}:${m.revision}`).join(","),
    safeWidth,
    expanded ? "1" : "0",
    expandKeys,
    getToolThemeFingerprint(theme, { syntax: false }),
  ].join("\0");

  const render = () => {
    const paint = agPaint(theme);
    const status = groupStatus(members);
    const rail = agRail(paint, safeWidth);
    const bodyRoom = Math.max(1, safeWidth - agRailWidth(safeWidth));

    if (!expanded && members.length === 1 && isSimpleRead(member)) {
      const target = cleanInlineText(member.path || member.fullPath || "file");
      return [
        agHeading({
          paint,
          status: "completed",
          verb: "Read",
          target,
          width: safeWidth,
          targetIsPath: true,
        }),
      ];
    }

    if (!expanded && members.length > 1 && members.every(isSimpleRead)) {
      const heading = agHeading({
        paint,
        status: "completed",
        verb: `Read ${members.length} files`,
        width: safeWidth,
      });
      const names = disambiguatedNames(members);
      const sep = paint.fg("dim", " · ");
      const sepW = 3;
      const wrappedRows: string[] = [];
      let current = "";
      let currentW = 0;
      let consumed = 0;

      for (let i = 0; i < names.length; i++) {
        const piece = paint.fg("muted", names[i]!);
        const pieceW = visibleWidth(piece);
        if (currentW === 0) {
          current = fitText(piece, bodyRoom, { ellipsis: "…" });
          currentW = visibleWidth(current);
          consumed++;
        } else if (currentW + sepW + pieceW <= bodyRoom) {
          current += `${sep}${piece}`;
          currentW += sepW + pieceW;
          consumed++;
        } else {
          wrappedRows.push(`${rail}${current}`);
          if (wrappedRows.length >= COLLAPSED_BATCH_LINES) break;
          current = fitText(piece, bodyRoom, { ellipsis: "…" });
          currentW = visibleWidth(current);
          consumed++;
        }
      }
      if (current && wrappedRows.length < COLLAPSED_BATCH_LINES) {
        wrappedRows.push(`${rail}${current}`);
      }
      const hiddenFiles = names.length - consumed;
      if (hiddenFiles > 0) {
        wrappedRows.push(agTruncationRow(theme, safeWidth, hiddenFiles, "more", expandKeys));
      }
      return [heading, ...wrappedRows];
    }

    const verb = status === "running" || status === "pending"
      ? members.length === 1 ? "Reading" : `Reading ${members.length} files`
      : members.length === 1 ? "Read" : `Read ${members.length} files`;
    const singleTarget = members.length === 1 ? cleanInlineText(member.path || member.fullPath || "file") : "";
    const out: string[] = [
      agHeading({
        paint,
        status,
        verb,
        target: singleTarget,
        width: safeWidth,
        targetIsPath: Boolean(singleTarget),
      }),
    ];

    for (const item of members) {
      const pathText = cleanInlineText(item.path || item.fullPath || "file");
      const metaParts: string[] = [];
      const range = formatLineRange(item);
      if (range) metaParts.push(range);

      const hasImage = Boolean(item.content?.some((part) => part.type === "image"));
      const { text: sourceText, notice, lineCount } = splitReadSource(item);
      if (hasImage) {
        metaParts.push("image");
      } else if (item.status === "completed" && lineCount > 0) {
        metaParts.push(`${lineCount} ${lineCount === 1 ? "line" : "lines"}`);
      }
      if (item.details?.truncation?.truncated) metaParts.push("truncated");

      const itemFailure = item.status === "failed" ? fileFailureStatus(item.content) : undefined;
      if (itemFailure === "interrupted") metaParts.push("interrupted");
      else if (itemFailure === "failed") metaParts.push("failed");
      else if (item.status === "running" || item.status === "pending") metaParts.push("…");

      const metaStyled = metaParts.length > 0
        ? `  ${paint.fg("dim", "· ")}${paint.fg(itemFailure === "failed" ? "error" : itemFailure === "interrupted" ? "warning" : "dim", metaParts.join(" · "))}`
        : "";

      if (members.length > 1 || metaParts.length > 0) {
        const pathRoom = Math.max(8, bodyRoom - visibleWidth(metaStyled));
        const fittedPath = paint.fg("text", middleEllipsis(pathText, pathRoom));
        out.push(fitText(`${rail}${fittedPath}${metaStyled}`, safeWidth, { ellipsis: "…" }));
      }

      if (itemFailure) {
        const errLines = cleanTerminalText(sourceText).split("\n");
        const firstErr = errLines.find((l) => l.trim().length > 0) ?? "(error details unavailable)";
        const errToken = itemFailure === "interrupted" ? "warning" : "error";
        out.push(fitText(`${rail}${paint.fg(errToken, cleanInlineText(firstErr))}`, safeWidth, { ellipsis: "…" }));
        continue;
      }

      if ((item.details as { imageUnsupportedByModel?: boolean } | undefined)?.imageUnsupportedByModel) {
        for (const warnLine of wrapTextWithAnsi(paint.fg("warning", "Image input is not supported by the active model."), bodyRoom)) {
          out.push(fitText(`${rail}${warnLine}`, safeWidth, { ellipsis: "…" }));
        }
      }

      if (expanded && !hasImage) {
        const shown = sourceText ? readHead(cleanTerminalText(sourceText), EXPANDED_LINE_LIMIT, lineCount) : [];
        if (shown.length > 0) {
          const startLine = item.offset ?? 1;
          const numWidth = String(startLine + shown.length - 1).length;
          for (let i = 0; i < shown.length; i++) {
            const lineNo = paint.fg("dim", String(startLine + i).padStart(numWidth));
            const content = paint.fg("toolOutput", shown[i]!);
            out.push(fitText(`${rail}  ${lineNo}  ${content}`, safeWidth, { ellipsis: "…" }));
          }
          const remaining = Math.max(0, lineCount - shown.length);
          if (remaining > 0) {
            out.push(fitText(`${rail}${paint.fg("dim", `… +${remaining} lines`)}`, safeWidth, { ellipsis: "…" }));
          }
        }
        if (notice) {
          for (const noticeLine of wrapTextWithAnsi(paint.fg("dim", cleanTerminalText(notice)), bodyRoom)) {
            out.push(fitText(`${rail}${noticeLine}`, safeWidth, { ellipsis: "…" }));
          }
        }
      }
    }

    return out;
  };
  const slot = `ag-read\0${member.cache.identity(member.group)}`;
  return member.cache.linesForRevision?.(slot, member.group.version, cacheKey, render)
    ?? member.cache.lines(cacheKey, render);
}
