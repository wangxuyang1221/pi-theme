import { basename } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { cleanTerminalText as clean } from "../../../shared/ui/explore-output.js";
import { fitToWidth, measureVisibleWidth, normalizeWidth, wrapTextWithAnsiFast } from "../../../shared/ui/layout.js";
import type { ReadMember, ReadRow } from "../../../shared/ui/read-groups.js";
import type { RenderCacheScope } from "../../../shared/ui/render-cache.js";
import { getThemeMemoToken, getToolThemeFingerprint } from "../../../shared/ui/theme-fingerprint.js";
import { fileFailureStatus, toolStatusColor } from "../../../shared/ui/tool-status.js";
import { codexToolMarker, colorModeOf, isNoColor } from "./codex-palette.js";

const PREVIEW_LINES = 3;
const EXPANDED_LINES = 40;
const PREVIEW_CHARS = 512;
const ELLIPSIS_OPTIONS = { ellipsis: "…" } as const;

interface SteadyReadCache {
  scope: RenderCacheScope;
  group: ReadMember["group"];
  groupVersion: number;
  width: number;
  expanded: boolean;
  themeToken: object;
  appearance: unknown;
  colorMode: "truecolor" | "256color";
  noColor: boolean;
  memberCount: number;
  // Single-member fast-path fields (avoids array allocs when memberCount === 1).
  m0Revision: number;
  m0Status: ReadRow["status"];
  m0Path: string;
  m0Offset: number | undefined;
  m0Limit: number | undefined;
  m0Details: ReadRow["details"];
  m0Truncated: boolean;
  m0ImgWarn: string;
  // Multi-member snapshot arrays (only allocated when memberCount > 1).
  members?: readonly ReadRow[];
  revisions?: readonly number[];
  statuses?: readonly ReadRow["status"][];
  paths?: readonly string[];
  offsets?: readonly (number | undefined)[];
  limits?: readonly (number | undefined)[];
  details?: readonly ReadRow["details"][];
  truncated?: readonly boolean[];
  imgWarns?: readonly string[];
  lines: string[];
}

const steadyReadCache = new WeakMap<ReadMember, SteadyReadCache>();

function sourceKey(member: ReadRow): string {
  return `read-source\0${member.cache.identity(member)}\0${member.revision}\0${member.offset}\0${member.limit}`;
}

function extractReadText(content: ReadRow["content"]): string {
  if (!content || content.length === 0) return "";
  let first: string | undefined;
  let parts: string[] | undefined;
  for (let i = 0; i < content.length; i++) {
    const block = content[i]!;
    if (block.type !== "text") continue;
    const text = block.text ?? "";
    if (first === undefined) {
      first = text;
    } else {
      if (!parts) parts = [first];
      parts.push(text);
    }
  }
  if (parts) return parts.join("\n");
  return first ?? "";
}

function hasImageBlock(content: ReadRow["content"]): boolean {
  if (!content) return false;
  for (let i = 0; i < content.length; i++) {
    if (content[i]!.type === "image") return true;
  }
  return false;
}

function source(member: ReadRow): string[] {
  return member.cache.lines(sourceKey(member), () => {
    const text = extractReadText(member.content);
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
    const limit = Math.min(lineCount, expanded ? EXPANDED_LINES : PREVIEW_LINES);
    for (let index = 0; index < limit && start <= text.length; index++) {
      const newline = text.indexOf("\n", start);
      const end = newline < 0 ? text.length : newline;
      const stop = expanded ? end : Math.min(end, start + PREVIEW_CHARS);
      lines.push(clean(text.slice(start, stop)) + (stop < end ? "…" : ""));
      start = end + 1;
    }
    return lines;
  });
}

function cleanSingleLinePath(path: string): string {
  const cleaned = clean(path);
  return cleaned.includes("\n") ? cleaned.replace(/\n/gu, " ") : cleaned;
}

function readImageWarning(member: ReadRow): string {
  const raw = typeof member.details?.imageUnsupportedByModel === "string"
    ? cleanSingleLinePath(member.details.imageUnsupportedByModel).trim()
    : "";
  return raw ? `[${raw} does not support images; it saw a placeholder instead]` : "";
}

function isSimpleCompletedRead(member: ReadRow): boolean {
  return member.status === "completed"
    && member.offset === undefined
    && member.limit === undefined
    && !member.details?.truncation?.truncated
    && !hasImageBlock(member.content)
    && !readImageWarning(member);
}

function displayNames(members: readonly ReadRow[]): string[] {
  const cleanedPaths = new Array<string>(members.length);
  for (let i = 0; i < members.length; i++) {
    cleanedPaths[i] = cleanSingleLinePath(members[i]!.path) || "(unknown path)";
  }
  if (cleanedPaths.length === 1) return cleanedPaths;
  const baseCounts = new Map<string, number>();
  for (let i = 0; i < cleanedPaths.length; i++) {
    const p = cleanedPaths[i]!;
    const b = basename(p) || p;
    baseCounts.set(b, (baseCounts.get(b) ?? 0) + 1);
  }
  const out = new Array<string>(cleanedPaths.length);
  for (let i = 0; i < cleanedPaths.length; i++) {
    const p = cleanedPaths[i]!;
    const b = basename(p) || p;
    out[i] = (baseCounts.get(b) ?? 0) > 1 ? p : b;
  }
  return out;
}

function elidePathToWidth(path: string, maxWidth: number): string {
  if (measureVisibleWidth(path) <= maxWidth) return path;
  const slash = path.lastIndexOf("/");
  if (slash <= 0) return fitToWidth(path, maxWidth, ELLIPSIS_OPTIONS);
  const tail = path.slice(slash); // includes leading '/'
  const tailWidth = measureVisibleWidth(tail);
  const dirRoom = maxWidth - tailWidth;
  if (dirRoom >= 2) {
    return `${fitToWidth(path.slice(0, slash), dirRoom, ELLIPSIS_OPTIONS)}${tail}`;
  }
  return fitToWidth(path, maxWidth, ELLIPSIS_OPTIONS);
}

function renderDetailedMember(
  member: ReadRow,
  isFirstRow: boolean,
  expanded: boolean,
  theme: Theme,
  width: number,
): string[] {
  const cleaned = cleanSingleLinePath(member.path);
  const pending = member.status === "pending" || member.status === "running";
  const path = cleaned || (pending ? "…" : "(unknown path)");
  const failed = member.status === "failed";
  const status = failed ? fileFailureStatus(member.content) : member.status;
  const failureColor = toolStatusColor(status);
  const [text = "", notice = "", sourceCount] = pending ? [] : source(member);
  const lineCount = pending ? 0 : sourceCount === undefined ? count(member, text) : Number(sourceCount);
  const image = hasImageBlock(member.content);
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
  // Static widths: branchPrefix is 4 cols when width >= 6 (else 0), "Read" is 4 cols, space is 1 col.
  const fixedWidth = (width >= 6 ? 9 : 5) + (suffix ? measureVisibleWidth(suffix) : 0);
  const fittedPath = width > fixedWidth ? elidePathToWidth(path, width - fixedWidth) : path;
  const lines: string[] = [
    fitToWidth(`${branchPrefix}${verb} ${theme.fg("text", fittedPath)}${suffix}`, width, ELLIPSIS_OPTIONS),
  ];

  const subIndent = width >= 8 ? "    " : "";
  if (failed) {
    const firstNl = text.indexOf("\n");
    const firstErr = clean(firstNl < 0 ? text : text.slice(0, firstNl)) || "Read failed";
    lines.push(fitToWidth(`${subIndent}${theme.fg(failureColor, firstErr)}`, width, ELLIPSIS_OPTIONS));
  } else if (expanded && !pending && lineCount > 0) {
    const shown = prefixes(member, text, true, lineCount);
    const offsetStart = member.offset ?? 1;
    const numberWidth = String(offsetStart + shown.length - 1).length;
    for (let index = 0; index < shown.length; index++) {
      const ln = String(offsetStart + index).padStart(numberWidth);
      lines.push(fitToWidth(`${subIndent}${theme.fg("dim", `${ln}  `)}${theme.fg("toolOutput", shown[index]!)}`, width, ELLIPSIS_OPTIONS));
    }
    if (lineCount > shown.length) {
      lines.push(fitToWidth(`${subIndent}${theme.fg("dim", `… +${lineCount - shown.length} lines`)}`, width, ELLIPSIS_OPTIONS));
    }
  }
  if (notice && expanded) {
    lines.push(fitToWidth(`${subIndent}${theme.fg("dim", clean(notice))}`, width, ELLIPSIS_OPTIONS));
  }
  if (imageWarning) {
    const contentWidth = Math.max(1, width - subIndent.length);
    for (const wrapped of wrapTextWithAnsiFast(imageWarning, contentWidth)) {
      lines.push(fitToWidth(`${subIndent}${theme.fg("warning", wrapped)}`, width, ELLIPSIS_OPTIONS));
    }
  }
  return lines;
}

function matchesSteadyRead(
  steady: SteadyReadCache,
  member: ReadMember,
  members: readonly ReadRow[],
  width: number,
  expanded: boolean,
  themeToken: object,
  appearance: unknown,
  colorMode: "truecolor" | "256color",
  noColor: boolean,
): boolean {
  if (
    steady.scope !== member.cache
    || steady.group !== member.group
    || steady.groupVersion !== member.group.version
    || steady.width !== width
    || steady.expanded !== expanded
    || steady.themeToken !== themeToken
    || steady.appearance !== appearance
    || steady.colorMode !== colorMode
    || steady.noColor !== noColor
    || steady.memberCount !== members.length
  ) {
    return false;
  }
  if (members.length === 1) {
    const item = members[0]!;
    return (
      steady.m0Revision === item.revision
      && steady.m0Status === item.status
      && steady.m0Path === item.path
      && steady.m0Offset === item.offset
      && steady.m0Limit === item.limit
      && steady.m0Details === item.details
      && steady.m0Truncated === Boolean(item.details?.truncation?.truncated)
      && steady.m0ImgWarn === (typeof item.details?.imageUnsupportedByModel === "string" ? item.details.imageUnsupportedByModel : "")
    );
  }
  const sMembers = steady.members!;
  const sRevs = steady.revisions!;
  const sStatuses = steady.statuses!;
  const sPaths = steady.paths!;
  const sOffsets = steady.offsets!;
  const sLimits = steady.limits!;
  const sDetails = steady.details!;
  const sTrunc = steady.truncated!;
  const sImgWarns = steady.imgWarns!;
  for (let i = 0; i < members.length; i++) {
    const item = members[i]!;
    if (
      sMembers[i] !== item
      || sRevs[i] !== item.revision
      || sStatuses[i] !== item.status
      || sPaths[i] !== item.path
      || sOffsets[i] !== item.offset
      || sLimits[i] !== item.limit
      || sDetails[i] !== item.details
      || sTrunc[i] !== Boolean(item.details?.truncation?.truncated)
      || sImgWarns[i] !== (typeof item.details?.imageUnsupportedByModel === "string" ? item.details.imageUnsupportedByModel : "")
    ) {
      return false;
    }
  }
  return true;
}

function saveSteadyRead(
  member: ReadMember,
  members: readonly ReadRow[],
  width: number,
  expanded: boolean,
  themeToken: object,
  appearance: unknown,
  colorMode: "truecolor" | "256color",
  noColor: boolean,
  lines: string[],
): void {
  const m0 = members[0]!;
  const entry: SteadyReadCache = {
    scope: member.cache,
    group: member.group,
    groupVersion: member.group.version,
    width,
    expanded,
    themeToken,
    appearance,
    colorMode,
    noColor,
    memberCount: members.length,
    m0Revision: m0.revision,
    m0Status: m0.status,
    m0Path: m0.path,
    m0Offset: m0.offset,
    m0Limit: m0.limit,
    m0Details: m0.details,
    m0Truncated: Boolean(m0.details?.truncation?.truncated),
    m0ImgWarn: typeof m0.details?.imageUnsupportedByModel === "string" ? m0.details.imageUnsupportedByModel : "",
    lines,
  };
  if (members.length > 1) {
    const len = members.length;
    const sMembers = new Array<ReadRow>(len);
    const sRevs = new Array<number>(len);
    const sStatuses = new Array<ReadRow["status"]>(len);
    const sPaths = new Array<string>(len);
    const sOffsets = new Array<number | undefined>(len);
    const sLimits = new Array<number | undefined>(len);
    const sDetails = new Array<ReadRow["details"]>(len);
    const sTrunc = new Array<boolean>(len);
    const sImgWarns = new Array<string>(len);
    for (let i = 0; i < len; i++) {
      const item = members[i]!;
      sMembers[i] = item;
      sRevs[i] = item.revision;
      sStatuses[i] = item.status;
      sPaths[i] = item.path;
      sOffsets[i] = item.offset;
      sLimits[i] = item.limit;
      sDetails[i] = item.details;
      sTrunc[i] = Boolean(item.details?.truncation?.truncated);
      sImgWarns[i] = typeof item.details?.imageUnsupportedByModel === "string" ? item.details.imageUnsupportedByModel : "";
    }
    entry.members = sMembers;
    entry.revisions = sRevs;
    entry.statuses = sStatuses;
    entry.paths = sPaths;
    entry.offsets = sOffsets;
    entry.limits = sLimits;
    entry.details = sDetails;
    entry.truncated = sTrunc;
    entry.imgWarns = sImgWarns;
  }
  steadyReadCache.set(member, entry);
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
  const themeToken = getThemeMemoToken(theme);
  const noColor = isNoColor();
  const colorMode = colorModeOf(theme);
  const appearance = theme.appearance;

  if (themeToken !== undefined && member.cache.active) {
    const steady = steadyReadCache.get(member);
    if (steady !== undefined && matchesSteadyRead(steady, member, members, width, expanded, themeToken, appearance, colorMode, noColor)) {
      return steady.lines;
    }
  }

  const groupIdentity = member.cache.identity(member);
  let revisionSum = member.group.version;
  let membersSig = "";
  for (let i = 0; i < members.length; i++) {
    const item = members[i]!;
    revisionSum += item.revision;
    if (i > 0) membersSig += "\x1f";
    membersSig += `${item.id}:${item.revision}:${item.status}:${item.path}:${item.offset ?? ""}:${item.limit ?? ""}:${item.details?.truncation?.truncated ? "1" : "0"}:${typeof item.details?.imageUnsupportedByModel === "string" ? item.details.imageUnsupportedByModel : ""}`;
  }
  const themeKey = getToolThemeFingerprint(theme);
  const layoutKey = `codex-read-layout\0${groupIdentity}\0${member.group.version}\0${expanded ? "1" : "0"}\0${width}\0${themeKey}\0${membersSig}`;
  const compute = (): string[] => {
    let active = false;
    for (let i = 0; i < members.length; i++) {
      const s = members[i]!.status;
      if (s === "pending" || s === "running") {
        active = true;
        break;
      }
    }
    let groupStatus: "running" | "completed" | "failed" | "interrupted" = active ? "running" : "completed";
    if (!active) {
      for (let i = 0; i < members.length; i++) {
        const item = members[i]!;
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
    const header = fitToWidth(`${marker} ${theme.bold(theme.fg("toolTitle", active ? "Exploring" : "Explored"))}`, width, ELLIPSIS_OPTIONS);

    let allSimple = !expanded;
    if (allSimple) {
      for (let i = 0; i < members.length; i++) {
        if (!isSimpleCompletedRead(members[i]!)) {
          allSimple = false;
          break;
        }
      }
    }
    if (allSimple) {
      const uniqueNames = Array.from(new Set(displayNames(members)));
      const branchPrefix = width >= 6 ? theme.fg("dim", "  └ ") : "";
      const verb = `${theme.fg("accent", "Read")} `;
      const firstPrefix = `${branchPrefix}${verb}`;
      // Static width: "  └ " (4 cols when width >= 6) + "Read " (5 cols).
      const firstPrefixW = width >= 6 ? 9 : 5;
      const room = Math.max(1, width - firstPrefixW);
      if (uniqueNames.length === 1) {
        const fitted = elidePathToWidth(uniqueNames[0]!, room);
        return [header, fitToWidth(`${firstPrefix}${theme.fg("text", fitted)}`, width, ELLIPSIS_OPTIONS)];
      }
      const sep = theme.fg("dim", ", ");
      let joined = theme.fg("text", uniqueNames[0]!);
      for (let i = 1; i < uniqueNames.length; i++) {
        joined += sep + theme.fg("text", uniqueNames[i]!);
      }
      const contIndent = " ".repeat(firstPrefixW);
      const wrapped = wrapTextWithAnsiFast(joined, room);
      const out = new Array<string>(1 + wrapped.length);
      out[0] = header;
      for (let idx = 0; idx < wrapped.length; idx++) {
        out[idx + 1] = fitToWidth(`${idx === 0 ? firstPrefix : contIndent}${wrapped[idx]!}`, width, ELLIPSIS_OPTIONS);
      }
      return out;
    }

    const lines = [header];
    for (let index = 0; index < members.length; index++) {
      const detailed = renderDetailedMember(members[index]!, index === 0, expanded, theme, width);
      for (let j = 0; j < detailed.length; j++) lines.push(detailed[j]!);
    }
    return lines;
  };

  const result = member.cache.linesForRevision
    ? member.cache.linesForRevision(`codex-read-group\0${groupIdentity}`, revisionSum, layoutKey, compute)
    : member.cache.lines(layoutKey, compute);
  if (themeToken !== undefined && member.cache.active) {
    saveSteadyRead(member, members, width, expanded, themeToken, appearance, colorMode, noColor, result);
  }
  return result;
}
