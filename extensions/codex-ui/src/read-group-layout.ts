import { basename } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { fitToWidth, normalizeWidth } from "../../../shared/ui/layout.js";
import type { ReadMember, ReadRow } from "../../../shared/ui/read-groups.js";
import { fileFailureStatus, toolStatusColor } from "../../../shared/ui/tool-status.js";
import { codexToolMarker } from "./codex-palette.js";

const PREVIEW_LINES = 3;
const EXPANDED_LINES = 40;
const PREVIEW_CHARS = 512;

function clean(text: string): string {
  return stripTerminalSequences(text)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ud800-\udfff\u202a-\u202e\u2066-\u2069\ufff9-\ufffb]/gu, "")
    .replace(/\t/gu, "  ");
}

function sourceKey(member: ReadRow): string {
  return `read-source\0${member.cache.identity(member)}\0${member.revision}\0${member.offset}\0${member.limit}`;
}

function source(member: ReadRow): string[] {
  return member.cache.lines(sourceKey(member), () => {
    const text = (member.content ?? []).filter(block => block.type === "text").map(block => block.text ?? "").join("\n");
    if (member.status === "failed") return [text, ""];
    const truncation = member.details?.truncation;
    if (truncation?.truncated) {
      if (truncation.firstLineExceedsLimit) return ["", text, "0"];
      if (typeof truncation.content === "string" && text.startsWith(truncation.content + "\n\n[Showing lines ")) {
        return [truncation.content, text.slice(truncation.content.length + 2), String(truncation.outputLines)];
      }
    }
    const footer = text.lastIndexOf("\n\n[");
    if (member.limit !== undefined && footer >= 0) {
      const notice = text.slice(footer + 2);
      const match = notice.match(/^\[\d+ more lines in file\. Use offset=(\d+) to continue\.\]$/u);
      if (match && Number(match[1]) === (member.offset ?? 1) + member.limit) {
        return [text.slice(0, footer), notice, String(member.limit)];
      }
    }
    return [text, ""];
  });
}

function count(member: ReadRow, text: string): number {
  return member.cache.count(`${sourceKey(member)}\0count`, () => {
    if (!text) return 0;
    let total = text.endsWith("\n") ? 0 : 1;
    for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) total++;
    return total;
  });
}

function prefixes(member: ReadRow, text: string, expanded: boolean, lineCount: number): string[] {
  return member.cache.lines(`${sourceKey(member)}\0prefix\0${expanded}`, () => {
    const lines: string[] = [];
    let start = 0;
    for (let index = 0; index < Math.min(lineCount, expanded ? EXPANDED_LINES : PREVIEW_LINES) && start <= text.length; index++) {
      const newline = text.indexOf("\n", start);
      const end = newline < 0 ? text.length : newline;
      const stop = expanded ? end : Math.min(end, start + PREVIEW_CHARS);
      lines.push(clean(text.slice(start, stop)) + (stop < end ? "…" : ""));
      start = end + 1;
    }
    return lines;
  });
}

function readImageWarning(member: ReadRow): string {
  const raw = typeof member.details?.imageUnsupportedByModel === "string"
    ? clean(member.details.imageUnsupportedByModel).replace(/\n/gu, " ").trim()
    : "";
  return raw ? `[${raw} does not support images; it saw a placeholder instead]` : "";
}

function isSimpleCompletedRead(member: ReadRow): boolean {
  return member.status === "completed"
    && member.offset === undefined
    && member.limit === undefined
    && !member.details?.truncation?.truncated
    && !member.content?.some(b => b.type === "image")
    && !readImageWarning(member);
}

function displayNames(members: readonly ReadRow[]): string[] {
  const cleanedPaths = members.map(m => clean(m.path).replace(/\n/gu, " ") || "(unknown path)");
  if (cleanedPaths.length === 1) return cleanedPaths;
  const baseCounts = new Map<string, number>();
  for (const p of cleanedPaths) {
    const b = basename(p) || p;
    baseCounts.set(b, (baseCounts.get(b) ?? 0) + 1);
  }
  return cleanedPaths.map(p => {
    const b = basename(p) || p;
    return (baseCounts.get(b) ?? 0) > 1 ? p : b;
  });
}

function elidePathToWidth(path: string, maxWidth: number): string {
  if (visibleWidth(path) <= maxWidth) return path;
  const slash = path.lastIndexOf("/");
  if (slash <= 0) return fitToWidth(path, maxWidth, { ellipsis: "…" });
  const tail = path.slice(slash); // includes leading '/'
  const tailWidth = visibleWidth(tail);
  const dirRoom = maxWidth - tailWidth;
  if (dirRoom >= 2) {
    return `${fitToWidth(path.slice(0, slash), dirRoom, { ellipsis: "…" })}${tail}`;
  }
  return fitToWidth(path, maxWidth, { ellipsis: "…" });
}

function renderDetailedMember(
  member: ReadRow,
  isFirstRow: boolean,
  expanded: boolean,
  theme: Theme,
  width: number,
): string[] {
  const cleaned = clean(member.path).replace(/\n/gu, " ");
  const pending = member.status === "pending" || member.status === "running";
  const path = cleaned || (pending ? "…" : "(unknown path)");
  const failed = member.status === "failed";
  const status = failed ? fileFailureStatus(member.content) : member.status;
  const failureColor = toolStatusColor(status);
  const [text = "", notice = "", sourceCount] = pending ? [] : source(member);
  const lineCount = pending ? 0 : sourceCount === undefined ? count(member, text) : Number(sourceCount);
  const image = member.content?.some(block => block.type === "image");
  const imageWarning = pending || failed ? "" : readImageWarning(member);

  const metaParts: string[] = [];
  if (pending) metaParts.push("reading…");
  else if (status === "interrupted") metaParts.push("interrupted");
  else if (failed) metaParts.push("failed");
  else if (image) metaParts.push("Image loaded");
  else {
    if (lineCount > 0 && (member.offset !== undefined || member.limit !== undefined)) {
      metaParts.push(`L${member.offset ?? 1}–${(member.offset ?? 1) + lineCount - 1}`);
    }
    if (expanded) metaParts.push(`${lineCount} ${lineCount === 1 ? "line" : "lines"}`);
    if (member.details?.truncation?.truncated) metaParts.push("truncated");
  }

  const branchPrefix = width >= 6 ? theme.fg("dim", isFirstRow ? "  └ " : "    ") : "";
  const verb = theme.fg("accent", "Read");
  const suffix = metaParts.length > 0
    ? ` ${theme.fg(failed ? failureColor : "dim", `(${metaParts.join(" · ")})`)}`
    : "";
  const fixedWidth = visibleWidth(branchPrefix) + visibleWidth(verb) + 1 + visibleWidth(suffix);
  const fittedPath = width > fixedWidth ? elidePathToWidth(path, width - fixedWidth) : path;
  const lines: string[] = [
    fitToWidth(`${branchPrefix}${verb} ${theme.fg("text", fittedPath)}${suffix}`, width, { ellipsis: "…" }),
  ];

  const subIndent = width >= 8 ? "    " : "";
  if (failed) {
    const firstErr = clean(text.slice(0, text.indexOf("\n") < 0 ? text.length : text.indexOf("\n"))) || "Read failed";
    lines.push(fitToWidth(`${subIndent}${theme.fg(failureColor, firstErr)}`, width, { ellipsis: "…" }));
  } else if (expanded && !pending && lineCount > 0) {
    const shown = prefixes(member, text, true, lineCount);
    const numberWidth = String((member.offset ?? 1) + shown.length - 1).length;
    for (let index = 0; index < shown.length; index++) {
      const ln = String((member.offset ?? 1) + index).padStart(numberWidth);
      lines.push(fitToWidth(`${subIndent}${theme.fg("dim", `${ln}  `)}${theme.fg("toolOutput", shown[index]!)}`, width, { ellipsis: "…" }));
    }
    if (lineCount > shown.length) {
      lines.push(fitToWidth(`${subIndent}${theme.fg("dim", `… +${lineCount - shown.length} lines`)}`, width, { ellipsis: "…" }));
    }
  }
  if (notice && expanded) {
    lines.push(fitToWidth(`${subIndent}${theme.fg("dim", clean(notice))}`, width, { ellipsis: "…" }));
  }
  if (imageWarning) {
    const contentWidth = Math.max(1, width - subIndent.length);
    for (const wrapped of wrapTextWithAnsi(imageWarning, contentWidth)) {
      lines.push(fitToWidth(`${subIndent}${theme.fg("warning", wrapped)}`, width, { ellipsis: "…" }));
    }
  }
  return lines;
}

/**
 * Codex CLI v0.172.0 Exploring / Explored layout (exec_cell/render.rs:362-497):
 *   • Explored
 *     └ Read a.ts, b.ts
 */
export function renderReadGroup(member: ReadMember, expanded: boolean, theme: Theme, availableWidth: number): string[] {
  const width = normalizeWidth(availableWidth);
  if (!width || member.group.members[0] !== member) return [];

  const members = member.group.members;
  const active = members.some(item => item.status === "pending" || item.status === "running");
  let groupStatus: "running" | "completed" | "failed" | "interrupted" = active ? "running" : "completed";
  if (!active) {
    for (const item of members) {
      if (item.status !== "failed") continue;
      const failure = fileFailureStatus(item.content);
      if (failure === "failed") {
        groupStatus = "failed";
        break;
      }
      groupStatus = "interrupted";
    }
  }
  const marker = codexToolMarker(theme, groupStatus, "explore");
  const header = fitToWidth(`${marker} ${theme.bold(theme.fg("toolTitle", active ? "Exploring" : "Explored"))}`, width, { ellipsis: "…" });

  if (!expanded && members.every(isSimpleCompletedRead)) {
    const uniqueNames = Array.from(new Set(displayNames(members)));
    const branchPrefix = width >= 6 ? theme.fg("dim", "  └ ") : "";
    const verb = `${theme.fg("accent", "Read")} `;
    const firstPrefix = `${branchPrefix}${verb}`;
    const room = Math.max(1, width - visibleWidth(firstPrefix));
    if (uniqueNames.length === 1) {
      const fitted = elidePathToWidth(uniqueNames[0]!, room);
      return [header, fitToWidth(`${firstPrefix}${theme.fg("text", fitted)}`, width, { ellipsis: "…" })];
    }
    const joined = uniqueNames.map(name => theme.fg("text", name)).join(theme.fg("dim", ", "));
    const contIndent = " ".repeat(visibleWidth(firstPrefix));
    const wrapped = wrapTextWithAnsi(joined, room);
    const out = [header];
    wrapped.forEach((segment, idx) => {
      out.push(fitToWidth(`${idx === 0 ? firstPrefix : contIndent}${segment}`, width, { ellipsis: "…" }));
    });
    return out;
  }

  const lines = [header];
  members.forEach((item, index) => {
    lines.push(...renderDetailedMember(item, index === 0, expanded, theme, width));
  });
  return lines;
}
