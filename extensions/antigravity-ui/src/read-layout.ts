import { basename } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { cleanInlineText, cleanTerminalText, extractResultText } from "../../../shared/ui/explore-output.js";
import { fastVisibleWidth, measureVisibleWidth, middleEllipsis, normalizeWidth, wrapTextWithAnsiFast } from "../../../shared/ui/layout.js";
import type { ReadMember } from "../../../shared/ui/read-groups.js";
import type { RenderCacheScope } from "../../../shared/ui/render-cache.js";
import { getThemeMemoToken, getToolThemeFingerprint } from "../../../shared/ui/theme-fingerprint.js";
import { fileFailureStatus, type ToolStatus } from "../../../shared/ui/tool-status.js";
import {
  ELLIPSIS_OPT,
  agPaint,
  colorModeOf,
  fitTextNoColor,
  getPlainFgWrap,
  isNoColor,
  spaces,
  type ColorMode,
} from "./palette.js";
import { agHeading, agRail, agRailWidth, agTruncationRow } from "./tool-grammar.js";

const EXPANDED_LINE_LIMIT = 40;
const COLLAPSED_BATCH_LINES = 3;

interface ReadItemMemo {
  revision: number;
  status: ToolStatus;
  offset: number | undefined;
  limit: number | undefined;
  content: ReadMember["content"];
  details: ReadMember["details"];
  hasImage: boolean;
  sourceText: string;
  notice: string;
  lineCount: number;
  cleanedNotice: string | undefined;
  expandedLines: readonly string[] | undefined;
}

interface ReadGroupSteadyMemo {
  scope: RenderCacheScope;
  groupVersion: number;
  memberCount: number;
  memberIds: string[];
  memberStatuses: ToolStatus[];
  memberRevisions: number[];
  width: number;
  expanded: boolean;
  expandKeys: string;
  noColor: boolean;
  colorMode: ColorMode;
  themeToken: object | null;
  lines: string[];
}

const readItemMemos = new WeakMap<ReadMember, ReadItemMemo>();
const readGroupSteadyMemos = new WeakMap<object, ReadGroupSteadyMemo>();

function groupStatus(members: readonly ReadMember[]): ToolStatus {
  for (let i = 0; i < members.length; i++) {
    if (members[i]!.status === "running") return "running";
  }
  for (let i = 0; i < members.length; i++) {
    if (members[i]!.status === "pending") return "pending";
  }
  let hasInterrupted = false;
  for (let i = 0; i < members.length; i++) {
    const m = members[i]!;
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
  for (let i = 0; i < members.length; i++) {
    const m = members[i]!;
    const base = basename(m.path || m.fullPath || "file");
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  const names = new Array<string>(members.length);
  for (let i = 0; i < members.length; i++) {
    const m = members[i]!;
    const raw = cleanInlineText(m.path || m.fullPath || "file");
    const base = basename(raw);
    names[i] = (counts.get(base) ?? 0) > 1 ? raw : base;
  }
  return names;
}

function formatLineRange(member: ReadMember): string {
  if (member.offset === undefined && member.limit === undefined) return "";
  const start = member.offset ?? 1;
  if (member.limit !== undefined) return `L${start}–${start + member.limit - 1}`;
  return `L${start}+`;
}

function splitReadSource(member: ReadMember): { sourceText: string; notice: string; lineCount: number } {
  const text = extractResultText(member.content);
  if (member.status === "failed" || !text) {
    return { sourceText: text, notice: "", lineCount: 0 };
  }

  const truncation = member.details?.truncation;
  if (truncation?.truncated) {
    if (truncation.firstLineExceedsLimit) {
      return { sourceText: "", notice: text, lineCount: 0 };
    }
    if (typeof truncation.content === "string" && text.startsWith(`${truncation.content}\n\n[Showing lines `)) {
      return {
        sourceText: truncation.content,
        notice: text.slice(truncation.content.length + 2),
        lineCount: truncation.outputLines,
      };
    }
  }

  const footer = text.lastIndexOf("\n\n[");
  if (member.limit !== undefined && footer >= 0) {
    const notice = text.slice(footer + 2);
    const match = notice.match(/^\[\d+ more lines in file\. Use offset=(\d+) to continue\.\]$/u);
    if (match && Number(match[1]) === (member.offset ?? 1) + member.limit) {
      const sourceText = text.slice(0, footer);
      return { sourceText, notice, lineCount: member.limit };
    }
  }

  return { sourceText: text, notice: "", lineCount: countSourceLines(text) };
}

function countSourceLines(text: string): number {
  if (!text) return 0;
  let total = text.endsWith("\n") ? 0 : 1;
  for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) total++;
  return total;
}

/**
 * Clean only up to `EXPANDED_LINE_LIMIT` lines when expanded, matching
 * `cleanTerminalText(sourceText).split("\n")` (with trailing-empty-line pop)
 * byte-for-byte without sanitizing the entire file.
 */
function extractExpandedCleanedLines(sourceText: string, lineCount: number): string[] {
  if (!sourceText) return [];

  let nlCount = 0;
  let pos = 0;
  let cutPos = -1;
  while (nlCount < EXPANDED_LINE_LIMIT) {
    const idx = sourceText.indexOf("\n", pos);
    if (idx === -1) break;
    nlCount++;
    cutPos = idx;
    pos = idx + 1;
  }

  if (nlCount === EXPANDED_LINE_LIMIT) {
    const firstEsc = sourceText.indexOf("\x1b");
    if (firstEsc === -1 || firstEsc >= cutPos) {
      return cleanTerminalText(sourceText.slice(0, cutPos)).split("\n");
    }
  }

  const cleanedLines = cleanTerminalText(sourceText).split("\n");
  if (cleanedLines.length > lineCount && lineCount > 0 && cleanedLines[cleanedLines.length - 1] === "") {
    cleanedLines.pop();
  }
  return cleanedLines.length > EXPANDED_LINE_LIMIT ? cleanedLines.slice(0, EXPANDED_LINE_LIMIT) : cleanedLines;
}

function getReadItemMemo(item: ReadMember): ReadItemMemo {
  let memo = readItemMemos.get(item);
  if (
    memo !== undefined
    && memo.revision === item.revision
    && memo.status === item.status
    && memo.offset === item.offset
    && memo.limit === item.limit
    && memo.content === item.content
    && memo.details === item.details
  ) {
    return memo;
  }

  const hasImage = Boolean(item.content?.some((part) => part.type === "image"));
  const { sourceText, notice, lineCount } = splitReadSource(item);
  memo = {
    revision: item.revision,
    status: item.status,
    offset: item.offset,
    limit: item.limit,
    content: item.content,
    details: item.details,
    hasImage,
    sourceText,
    notice,
    lineCount,
    cleanedNotice: undefined,
    expandedLines: undefined,
  };
  readItemMemos.set(item, memo);
  return memo;
}

function membersMatchSteady(memo: ReadGroupSteadyMemo, members: readonly ReadMember[]): boolean {
  if (memo.memberCount !== members.length) return false;
  for (let i = 0; i < members.length; i++) {
    const m = members[i]!;
    if (
      memo.memberIds[i] !== m.id
      || memo.memberStatuses[i] !== m.status
      || memo.memberRevisions[i] !== m.revision
    ) {
      return false;
    }
  }
  return true;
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

  const noColor = isNoColor();
  const themeToken = noColor ? null : getThemeMemoToken(theme);

  if (themeToken !== undefined && member.cache.active) {
    const steady = readGroupSteadyMemos.get(member.group);
    if (
      steady !== undefined
      && steady.scope === member.cache
      && steady.groupVersion === member.group.version
      && steady.width === safeWidth
      && steady.expanded === expanded
      && steady.expandKeys === expandKeys
      && steady.noColor === noColor
      && steady.themeToken === themeToken
      && membersMatchSteady(steady, members)
    ) {
      return steady.lines;
    }
  }

  const colorMode: ColorMode = noColor ? "truecolor" : colorModeOf(theme);

  const groupId = member.cache.identity(member.group);
  let memberSig = "";
  for (let i = 0; i < members.length; i++) {
    const m = members[i]!;
    memberSig += i === 0 ? `${m.id}:${m.status}:${m.revision}` : `,${m.id}:${m.status}:${m.revision}`;
  }
  const cacheKey = `ag-read\0${groupId}\0${member.group.version}\0${memberSig}\0${safeWidth}\0${expanded ? "1" : "0"}\0${expandKeys}\0${getToolThemeFingerprint(theme, { syntax: false })}`;

  const compute = (): string[] => {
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
        const pieceW = measureVisibleWidth(piece);
        if (currentW === 0) {
          current = fitTextNoColor(piece, bodyRoom, paint.noColor, ELLIPSIS_OPT);
          currentW = measureVisibleWidth(current);
          consumed++;
        } else if (currentW + sepW + pieceW <= bodyRoom) {
          current += `${sep}${piece}`;
          currentW += sepW + pieceW;
          consumed++;
        } else {
          wrappedRows.push(`${rail}${current}`);
          if (wrappedRows.length >= COLLAPSED_BATCH_LINES) break;
          current = fitTextNoColor(piece, bodyRoom, paint.noColor, ELLIPSIS_OPT);
          currentW = measureVisibleWidth(current);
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

    for (let mIdx = 0; mIdx < members.length; mIdx++) {
      const item = members[mIdx]!;
      const pathText = cleanInlineText(item.path || item.fullPath || "file");
      const metaParts: string[] = [];
      const range = formatLineRange(item);
      if (range) metaParts.push(range);

      const itemMemo = getReadItemMemo(item);
      const { hasImage, sourceText, notice, lineCount } = itemMemo;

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
        const pathRoom = Math.max(8, bodyRoom - (metaStyled ? measureVisibleWidth(metaStyled) : 0));
        const fittedPath = paint.fg("text", middleEllipsis(pathText, pathRoom));
        out.push(fitTextNoColor(`${rail}${fittedPath}${metaStyled}`, safeWidth, paint.noColor, ELLIPSIS_OPT));
      }

      if (itemFailure) {
        const errLines = cleanTerminalText(extractResultText(item.content)).split("\n");
        const firstErr = errLines.find((l) => l.trim().length > 0) ?? "(error details unavailable)";
        const errToken = itemFailure === "interrupted" ? "warning" : "error";
        out.push(fitTextNoColor(`${rail}${paint.fg(errToken, cleanInlineText(firstErr))}`, safeWidth, paint.noColor, ELLIPSIS_OPT));
        continue;
      }

      if ((item.details as { imageUnsupportedByModel?: boolean } | undefined)?.imageUnsupportedByModel) {
        const warnLines = wrapTextWithAnsiFast(paint.fg("warning", "Image input is not supported by the active model."), bodyRoom);
        for (let w = 0; w < warnLines.length; w++) {
          out.push(fitTextNoColor(`${rail}${warnLines[w]!}`, safeWidth, paint.noColor, ELLIPSIS_OPT));
        }
      }

      if (expanded && !hasImage) {
        const shown = itemMemo.expandedLines ?? (itemMemo.expandedLines = extractExpandedCleanedLines(sourceText, lineCount));
        if (shown.length > 0) {
          const startLine = item.offset ?? 1;
          const numWidth = String(startLine + shown.length - 1).length;
          const railW = agRailWidth(safeWidth);
          const contentRoom = safeWidth - railW - 4 - numWidth;
          const exactFit = contentRoom >= 2;
          const dimWrap = !paint.noColor && themeToken ? getPlainFgWrap(theme, "dim", themeToken) : undefined;
          const outWrap = !paint.noColor && themeToken ? getPlainFgWrap(theme, "toolOutput", themeToken) : undefined;
          for (let i = 0; i < shown.length; i++) {
            const numRaw = String(startLine + i);
            const paddedNum = numRaw.length >= numWidth ? numRaw : `${spaces(numWidth - numRaw.length)}${numRaw}`;
            const lineNo = paint.noColor
              ? paddedNum
              : dimWrap
                ? `${dimWrap.open}${paddedNum}${dimWrap.close}`
                : paint.fg("dim", paddedNum);
            const lineText = shown[i]!;
            if (exactFit) {
              const lineW = fastVisibleWidth(lineText);
              if (lineW >= 0 && lineW <= contentRoom) {
                const content = paint.noColor
                  ? lineText
                  : outWrap
                    ? (lineText.length > 0 ? `${outWrap.open}${lineText}${outWrap.close}` : "")
                    : paint.fg("toolOutput", lineText);
                out.push(`${rail}  ${lineNo}  ${content}`);
                continue;
              }
            }
            const content = paint.fg("toolOutput", lineText);
            out.push(fitTextNoColor(`${rail}  ${lineNo}  ${content}`, safeWidth, paint.noColor, ELLIPSIS_OPT));
          }
          const remaining = Math.max(0, lineCount - shown.length);
          if (remaining > 0) {
            out.push(fitTextNoColor(`${rail}${paint.fg("dim", `… +${remaining} lines`)}`, safeWidth, paint.noColor, ELLIPSIS_OPT));
          }
        }
        if (notice) {
          const cleanNotice = itemMemo.cleanedNotice ?? (itemMemo.cleanedNotice = cleanTerminalText(notice));
          const noticeLines = wrapTextWithAnsiFast(paint.fg("dim", cleanNotice), bodyRoom);
          for (let n = 0; n < noticeLines.length; n++) {
            out.push(fitTextNoColor(`${rail}${noticeLines[n]!}`, safeWidth, paint.noColor, ELLIPSIS_OPT));
          }
        }
      }
    }

    return out;
  };

  const result = member.cache.linesForRevision
    ? member.cache.linesForRevision(`ag-read:${groupId}:${expanded ? "1" : "0"}`, member.group.version, cacheKey, compute)
    : member.cache.lines(cacheKey, compute);

  if (themeToken !== undefined && member.cache.active) {
    const memberIds = new Array<string>(members.length);
    const memberStatuses = new Array<ToolStatus>(members.length);
    const memberRevisions = new Array<number>(members.length);
    for (let i = 0; i < members.length; i++) {
      const m = members[i]!;
      memberIds[i] = m.id;
      memberStatuses[i] = m.status;
      memberRevisions[i] = m.revision;
    }
    readGroupSteadyMemos.set(member.group, {
      scope: member.cache,
      groupVersion: member.group.version,
      memberCount: members.length,
      memberIds,
      memberStatuses,
      memberRevisions,
      width: safeWidth,
      expanded,
      expandKeys,
      noColor,
      colorMode,
      themeToken,
      lines: result,
    });
  } else {
    readGroupSteadyMemos.delete(member.group);
  }

  return result;
}
