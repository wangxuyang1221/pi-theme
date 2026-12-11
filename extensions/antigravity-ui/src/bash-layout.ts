import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import type { BashGroup, BashMember } from "../../../shared/ui/bash-groups.js";
import {
  cleanInlineText,
  cleanTerminalText,
  cleanTerminalTextIncremental,
  extractResultText,
  type CleanTerminalCache,
} from "../../../shared/ui/explore-output.js";
import {
  fastVisibleWidth,
  normalizeWidth,
  wrapSingleLineFast,
  wrapTextWithAnsiFast,
} from "../../../shared/ui/layout.js";
import type { RenderCacheScope } from "../../../shared/ui/render-cache.js";
import { getEditSyntaxFingerprint, getHighlightGrammarEpoch } from "../../../shared/ui/syntax-palette.js";
import { getToolThemeFingerprint } from "../../../shared/ui/theme-fingerprint.js";
import { bashFailureStatus, type ToolStatus } from "../../../shared/ui/tool-status.js";
import {
  agPaint,
  colorModeOf,
  fitTextNoColor,
  getStaticThemeToken,
  isNoColor,
  type ColorMode,
} from "./palette.js";
import { agHeading, agRail, agRailWidth, agTruncationRow } from "./tool-grammar.js";

const COLLAPSED_TAIL_LINES = 3;
const WRAP_LINE_CACHE_LIMIT = 2048;
const EXIT_CODE_RE = /^Command exited with code (-?\d+)$/;
const TIMEOUT_RE = /^Command timed out after \d+(?:\.\d+)? seconds$/;
const ABORTED_RE = /^Command aborted$/;
const SHOWING_LINES_RE = /^\[Showing lines \d+-\d+ of \d+(?: \([^)]*\))?\. Full output: (.+)\]$/;
const SAVE_ERROR_RE = /^\[Showing lines \d+-\d+ of \d+(?: \([^)]*\))?\. Full output could not be saved: (.+)\]$/;

export interface ParsedBashOutput {
  readonly lines: string[];
  readonly exitCode?: number;
  readonly fullOutputPath?: string;
  readonly fullOutputError?: string;
}

export interface BashIncrementalCleanCache {
  readonly cleanCache: CleanTerminalCache;
  readonly cleanedPrefix: string;
  readonly prefixLines: readonly string[];
}

function isBlankLine(line: string): boolean {
  const len = line.length;
  if (len === 0) return true;
  const first = line.charCodeAt(0);
  if (first > 0x20 && first < 0x7f) return false;
  return line.trim().length === 0;
}

function parseRawLines(
  rawLines: readonly string[],
  fullOutputFromDetails?: string,
  fullOutputErrorFromDetails?: string,
): ParsedBashOutput {
  let exitCode: number | undefined;
  let fullOutputPath = fullOutputFromDetails;
  let fullOutputError = fullOutputErrorFromDetails;
  let rawEnd = rawLines.length;

  while (rawEnd > 0) {
    const tail = rawLines[rawEnd - 1]!.trim();
    if (!tail) {
      rawEnd--;
      continue;
    }
    const exitMatch = EXIT_CODE_RE.exec(tail);
    if (exitMatch) {
      exitCode = Number(exitMatch[1]);
      rawEnd--;
      continue;
    }
    if (TIMEOUT_RE.test(tail) || ABORTED_RE.test(tail)) {
      rawEnd--;
      continue;
    }
    const showingMatch = SHOWING_LINES_RE.exec(tail);
    if (showingMatch) {
      fullOutputPath ??= showingMatch[1]!.trim();
      rawEnd--;
      continue;
    }
    const saveErrMatch = SAVE_ERROR_RE.exec(tail);
    if (saveErrMatch) {
      fullOutputError ??= saveErrMatch[1]!.trim();
      rawEnd--;
      continue;
    }
    break;
  }

  let start = 0;
  while (start < rawEnd && isBlankLine(rawLines[start]!)) start++;
  let end = rawEnd;
  while (end > start && isBlankLine(rawLines[end - 1]!)) end--;

  const lines: string[] = [];
  let prevBlank = false;
  for (let i = start; i < end; i++) {
    const line = rawLines[i]!;
    const blank = isBlankLine(line);
    if (blank && prevBlank) continue;
    lines.push(line);
    prevBlank = blank;
  }

  return { lines, exitCode, fullOutputPath, fullOutputError };
}

export function parseBashOutput(
  raw: string,
  fullOutputFromDetails?: string,
  fullOutputErrorFromDetails?: string,
): ParsedBashOutput {
  if (!raw) {
    return {
      lines: [],
      exitCode: undefined,
      fullOutputPath: fullOutputFromDetails,
      fullOutputError: fullOutputErrorFromDetails,
    };
  }
  const cleaned = cleanTerminalText(raw);
  const rawLines = cleaned ? cleaned.split("\n") : [];
  return parseRawLines(rawLines, fullOutputFromDetails, fullOutputErrorFromDetails);
}

/**
 * Incrementally clean and parse growing streaming bash/PowerShell output so
 * prefix lines ending on a newline are cleaned and split at most once.
 */
export function parseBashOutputIncremental(
  raw: string,
  prev?: BashIncrementalCleanCache,
  fullOutputFromDetails?: string,
  fullOutputErrorFromDetails?: string,
): { parsed: ParsedBashOutput; cache?: BashIncrementalCleanCache } {
  if (!raw) {
    return {
      parsed: {
        lines: [],
        exitCode: undefined,
        fullOutputPath: fullOutputFromDetails,
        fullOutputError: fullOutputErrorFromDetails,
      },
      cache: undefined,
    };
  }

  const { cleaned, cache: cleanCache } = cleanTerminalTextIncremental(raw, prev?.cleanCache);
  if (!cleaned) {
    return {
      parsed: {
        lines: [],
        exitCode: undefined,
        fullOutputPath: fullOutputFromDetails,
        fullOutputError: fullOutputErrorFromDetails,
      },
      cache: undefined,
    };
  }

  const nextCleanedPrefix = cleanCache.cleanedPrefix;
  let prefixLines: string[];
  let rawLines: string[];

  if (nextCleanedPrefix.length > 0) {
    if (
      prev !== undefined
      && prev.cleanedPrefix.length > 0
      && nextCleanedPrefix.length >= prev.cleanedPrefix.length
      && nextCleanedPrefix.startsWith(prev.cleanedPrefix)
    ) {
      if (nextCleanedPrefix.length === prev.cleanedPrefix.length) {
        prefixLines = prev.prefixLines as string[];
      } else {
        const addedPrefix = nextCleanedPrefix.slice(prev.cleanedPrefix.length, -1).split("\n");
        prefixLines = prev.prefixLines.concat(addedPrefix);
      }
    } else {
      prefixLines = nextCleanedPrefix.slice(0, -1).split("\n");
    }
    const suffix = cleaned.slice(nextCleanedPrefix.length);
    const suffixLines = suffix.split("\n");
    rawLines = prefixLines.concat(suffixLines);
    return {
      parsed: parseRawLines(rawLines, fullOutputFromDetails, fullOutputErrorFromDetails),
      cache: {
        cleanCache,
        cleanedPrefix: nextCleanedPrefix,
        prefixLines,
      },
    };
  }

  return {
    parsed: parseRawLines(cleaned.split("\n"), fullOutputFromDetails, fullOutputErrorFromDetails),
    cache: undefined,
  };
}

interface BashMemberMemo {
  // Incremental output parsing cache (width- and theme-independent).
  parsedOutRev: number;
  parsedDetailsPath: string | undefined;
  parsedDetailsErr: string | undefined;
  parsed: ParsedBashOutput | undefined;
  cleanCache: BashIncrementalCleanCache | undefined;

  // Syntax-highlighted command cache (independent of outputRevision and width).
  cmdRev: number;
  cmdRaw: string;
  cmdExpanded: boolean;
  cmdNoColor: boolean;
  cmdSyntaxFp: string;
  cmdFirstStyled: string;
  cmdExtraStyled: readonly string[] | undefined;

  // Per-line expanded wrap cache for unmodified real Theme instances (turns O(N^2) streaming into O(N)).
  wrapWidth: number;
  wrapNoColor: boolean;
  wrapColorMode: ColorMode;
  wrapThemeToken: object | null | undefined;
  wrapRail: string;
  wrapCache: Map<string, readonly string[]>;

  // O(1) steady-frame hit cache for unmodified real Theme instances.
  steadyScope: RenderCacheScope | undefined;
  steadyCmdRev: number;
  steadyOutRev: number;
  steadyStatus: ToolStatus | undefined;
  steadyWidth: number;
  steadyExpanded: boolean;
  steadyExpandKeys: string;
  steadyNoColor: boolean;
  steadyColorMode: ColorMode;
  steadyThemeToken: object | undefined;
  steadyGrammarEpoch: "eager" | "full" | undefined;
  steadyLines: string[] | undefined;
}

const bashMemberMemos = new WeakMap<BashMember, BashMemberMemo>();

function getBashMemberMemo(member: BashMember): BashMemberMemo {
  let memo = bashMemberMemos.get(member);
  if (!memo) {
    memo = {
      parsedOutRev: -1,
      parsedDetailsPath: undefined,
      parsedDetailsErr: undefined,
      parsed: undefined,
      cleanCache: undefined,
      cmdRev: -1,
      cmdRaw: "",
      cmdExpanded: false,
      cmdNoColor: false,
      cmdSyntaxFp: "",
      cmdFirstStyled: "",
      cmdExtraStyled: undefined,
      wrapWidth: -1,
      wrapNoColor: false,
      wrapColorMode: "truecolor",
      wrapThemeToken: undefined,
      wrapRail: "",
      wrapCache: new Map<string, readonly string[]>(),
      steadyScope: undefined,
      steadyCmdRev: -1,
      steadyOutRev: -1,
      steadyStatus: undefined,
      steadyWidth: -1,
      steadyExpanded: false,
      steadyExpandKeys: "",
      steadyNoColor: false,
      steadyColorMode: "truecolor",
      steadyThemeToken: undefined,
      steadyGrammarEpoch: undefined,
      steadyLines: undefined,
    };
    bashMemberMemos.set(member, memo);
  }
  return memo;
}

function getHighlightedCommand(
  memo: BashMemberMemo,
  member: BashMember,
  expanded: boolean,
  theme: Theme,
  noColor: boolean,
): { firstStyled: string; extraStyled: readonly string[] | undefined } {
  const cmdRaw = member.command || "";
  const syntaxFp = noColor ? "" : getEditSyntaxFingerprint(theme);
  if (
    memo.cmdRev === member.commandRevision
    && memo.cmdRaw === cmdRaw
    && memo.cmdExpanded === expanded
    && memo.cmdNoColor === noColor
    && memo.cmdSyntaxFp === syntaxFp
  ) {
    return { firstStyled: memo.cmdFirstStyled, extraStyled: memo.cmdExtraStyled };
  }

  const normalizedCmd = cmdRaw.includes("\r") ? cmdRaw.replace(/\r\n?/g, "\n") : cmdRaw;
  const cmdLines = normalizedCmd.split("\n");
  const firstCmdRaw = cleanInlineText(cmdLines[0] ?? "");
  const multiLine = cmdLines.length > 1;
  const firstDisplay = !expanded && multiLine ? `${firstCmdRaw} …` : firstCmdRaw;
  const firstStyled = !noColor && firstDisplay
    ? highlightCode(firstDisplay, "bash")[0] ?? firstDisplay
    : firstDisplay;

  let extraStyled: string[] | undefined;
  if (expanded && multiLine) {
    extraStyled = new Array<string>(cmdLines.length - 1);
    for (let i = 1; i < cmdLines.length; i++) {
      const lineText = cmdLines[i] ?? "";
      extraStyled[i - 1] = !noColor ? highlightCode(lineText, "bash")[0] ?? lineText : lineText;
    }
  }

  memo.cmdRev = member.commandRevision;
  memo.cmdRaw = cmdRaw;
  memo.cmdExpanded = expanded;
  memo.cmdNoColor = noColor;
  memo.cmdSyntaxFp = syntaxFp;
  memo.cmdFirstStyled = firstStyled;
  memo.cmdExtraStyled = extraStyled;
  return { firstStyled, extraStyled };
}

function getParsedMemberOutput(memo: BashMemberMemo, member: BashMember): ParsedBashOutput {
  const detailsPath = member.details?.fullOutputPath;
  const detailsErr = (member.details as { fullOutputError?: string } | undefined)?.fullOutputError;
  if (
    memo.parsed !== undefined
    && memo.parsedOutRev === member.outputRevision
    && memo.parsedDetailsPath === detailsPath
    && memo.parsedDetailsErr === detailsErr
  ) {
    return memo.parsed;
  }

  const rawText = extractResultText(member.content);
  const { parsed, cache } = parseBashOutputIncremental(rawText, memo.cleanCache, detailsPath, detailsErr);
  memo.parsedOutRev = member.outputRevision;
  memo.parsedDetailsPath = detailsPath;
  memo.parsedDetailsErr = detailsErr;
  memo.parsed = parsed;
  memo.cleanCache = cache;
  return parsed;
}

function renderBashMember(
  member: BashMember,
  expanded: boolean,
  theme: Theme,
  width: number,
  expandKeys: string,
): string[] {
  const memo = getBashMemberMemo(member);
  const noColor = isNoColor();
  const colorMode: ColorMode = noColor ? "truecolor" : colorModeOf(theme);
  const themeToken = getStaticThemeToken(theme);
  const grammarEpoch = !noColor && themeToken !== undefined ? getHighlightGrammarEpoch(theme) : undefined;

  if (
    themeToken !== undefined
    && member.cache.active
    && memo.steadyLines !== undefined
    && memo.steadyScope === member.cache
    && memo.steadyCmdRev === member.commandRevision
    && memo.steadyOutRev === member.outputRevision
    && memo.steadyStatus === member.status
    && memo.steadyWidth === width
    && memo.steadyExpanded === expanded
    && memo.steadyExpandKeys === expandKeys
    && memo.steadyNoColor === noColor
    && memo.steadyColorMode === colorMode
    && memo.steadyThemeToken === themeToken
    && memo.steadyGrammarEpoch === grammarEpoch
  ) {
    return memo.steadyLines;
  }

  const memberId = member.cache.identity(member);
  const themeFp = getToolThemeFingerprint(theme, { syntax: true });
  const cacheKey = `ag-bash\0${memberId}\0${member.commandRevision}\0${member.outputRevision}\0${member.status}\0${width}\0${expanded ? "1" : "0"}\0${expandKeys}\0${themeFp}`;

  const compute = (): string[] => {
    const paint = agPaint(theme);
    const rail = agRail(paint, width);
    const railW = agRailWidth(width);
    const bodyRoom = Math.max(1, width - railW);
    const parsed = getParsedMemberOutput(memo, member);

    let status: ToolStatus = member.status;
    let verb = "Ran";
    let meta = "";

    if (member.status === "pending") {
      verb = "Run";
    } else if (member.status === "running") {
      verb = "Running";
    } else if (member.status === "failed") {
      const failure = member.content ? bashFailureStatus(member.content) : "failed";
      status = failure;
      if (failure === "interrupted") {
        verb = "Interrupted";
      } else if (failure === "timed_out") {
        verb = "Timed out";
      } else {
        verb = "Failed";
        if (parsed.exitCode !== undefined) meta = `exit ${parsed.exitCode}`;
      }
    }

    const { firstStyled, extraStyled } = getHighlightedCommand(memo, member, expanded, theme, paint.noColor);

    const out: string[] = [
      agHeading({
        paint,
        status,
        verb,
        target: firstStyled,
        meta,
        width,
        targetAlreadyStyled: !paint.noColor,
      }),
    ];

    if (extraStyled) {
      for (let i = 0; i < extraStyled.length; i++) {
        out.push(fitTextNoColor(`    ${extraStyled[i]!}`, width, paint.noColor, { ellipsis: "…" }));
      }
    }

    if (parsed.lines.length === 0) {
      if (member.status !== "running" && member.status !== "pending") {
        out.push(fitTextNoColor(`${rail}${paint.fg("dim", "(no output)")}`, width, paint.noColor, { ellipsis: "…" }));
      }
    } else if (!expanded) {
      const hidden = Math.max(0, parsed.lines.length - COLLAPSED_TAIL_LINES);
      if (hidden > 0) {
        out.push(agTruncationRow(theme, width, hidden, hidden === 1 ? "line" : "lines", expandKeys));
      }
      const tailStart = Math.max(0, parsed.lines.length - COLLAPSED_TAIL_LINES);
      for (let i = tailStart; i < parsed.lines.length; i++) {
        out.push(fitTextNoColor(`${rail}${paint.fg("toolOutput", parsed.lines[i]!)}`, width, paint.noColor, { ellipsis: "…" }));
      }
    } else {
      const canReuseWrap = paint.noColor || themeToken !== undefined;
      const effectiveWrapToken = paint.noColor ? null : themeToken;
      const exactRoomFits = width > railW && bodyRoom >= 2;
      let outFgStart = "";
      let outFgEnd = "";
      let fastPlainFg = false;
      if (!paint.noColor && themeToken !== undefined) {
        const sample = theme.fg("toolOutput", "x");
        if (sample.endsWith("x\x1b[39m")) {
          outFgStart = sample.slice(0, sample.length - 6);
          outFgEnd = "\x1b[39m";
          fastPlainFg = true;
        }
      }

      if (
        canReuseWrap
        && (
          memo.wrapWidth !== width
          || memo.wrapNoColor !== paint.noColor
          || memo.wrapColorMode !== colorMode
          || memo.wrapThemeToken !== effectiveWrapToken
          || memo.wrapRail !== rail
        )
      ) {
        memo.wrapCache.clear();
        memo.wrapWidth = width;
        memo.wrapNoColor = paint.noColor;
        memo.wrapColorMode = colorMode;
        memo.wrapThemeToken = effectiveWrapToken;
        memo.wrapRail = rail;
      }

      const renderExpandedLine = (line: string): readonly string[] => {
        if (line.length === 0) {
          return [exactRoomFits ? rail : fitTextNoColor(rail, width, paint.noColor, { ellipsis: "…" })];
        }
        // Single-line fitting fast path: cleaned output has no ESC, so checking plain width skips
        // both SGR wrapping and redundant fitToWidth scanning.
        if (exactRoomFits) {
          const plainW = fastVisibleWidth(line);
          if (plainW >= 0 && plainW <= bodyRoom) {
            if (paint.noColor) return [`${rail}${line}`];
            if (fastPlainFg) return [`${rail}${outFgStart}${line}${outFgEnd}`];
            return [`${rail}${paint.fg("toolOutput", line)}`];
          }
        }
        // Multi-line plain-text fast path: wrap plain text (avoiding SGR tokenizer) whenever the
        // line has no trailing space that host wrapTextWithAnsi would retain before `\x1b[39m`.
        if (fastPlainFg && line.charCodeAt(line.length - 1) !== 0x20 && !line.includes("\x1b")) {
          const wrapped = wrapSingleLineFast(line, bodyRoom);
          const partCount = wrapped.length;
          if (partCount === 0) {
            return [exactRoomFits ? rail : fitTextNoColor(rail, width, false, { ellipsis: "…" })];
          }
          const built = new Array<string>(partCount);
          const lastIdx = partCount - 1;
          for (let p = 0; p < partCount; p++) {
            const styled = p === lastIdx
              ? `${outFgStart}${wrapped[p]!}${outFgEnd}`
              : `${outFgStart}${wrapped[p]!}`;
            built[p] = exactRoomFits
              ? `${rail}${styled}`
              : fitTextNoColor(`${rail}${styled}`, width, false, { ellipsis: "…" });
          }
          return built;
        }
        const painted = paint.fg("toolOutput", line);
        const wrapped = wrapSingleLineFast(painted, bodyRoom);
        const partCount = wrapped.length;
        if (partCount === 0) {
          return [exactRoomFits ? rail : fitTextNoColor(rail, width, paint.noColor, { ellipsis: "…" })];
        }
        const built = new Array<string>(partCount);
        for (let p = 0; p < partCount; p++) {
          const chunk = wrapped[p]!;
          built[p] = exactRoomFits && (!paint.noColor || !chunk.includes("\x1b"))
            ? `${rail}${chunk}`
            : fitTextNoColor(`${rail}${chunk}`, width, paint.noColor, { ellipsis: "…" });
        }
        return built;
      };

      for (let i = 0; i < parsed.lines.length; i++) {
        const line = parsed.lines[i]!;
        if (canReuseWrap) {
          let cachedRows = memo.wrapCache.get(line);
          if (cachedRows === undefined) {
            cachedRows = renderExpandedLine(line);
            if (memo.wrapCache.size >= WRAP_LINE_CACHE_LIMIT) memo.wrapCache.clear();
            memo.wrapCache.set(line, cachedRows);
          }
          for (let r = 0; r < cachedRows.length; r++) {
            out.push(cachedRows[r]!);
          }
        } else {
          const rows = renderExpandedLine(line);
          for (let r = 0; r < rows.length; r++) {
            out.push(rows[r]!);
          }
        }
      }

      const contIndent = railW === 4 ? "    " : railW === 2 ? "  " : " ".repeat(railW);
      if (parsed.fullOutputPath) {
        const chunks = wrapTextWithAnsiFast(paint.fg("dim", `full output: ${parsed.fullOutputPath}`), bodyRoom);
        for (let i = 0; i < chunks.length; i++) {
          out.push(fitTextNoColor(`${i === 0 ? rail : contIndent}${chunks[i]!}`, width, paint.noColor, { ellipsis: "…" }));
        }
      }
      if (parsed.fullOutputError) {
        const chunks = wrapTextWithAnsiFast(
          paint.fg("warning", `full output could not be saved: ${parsed.fullOutputError}`),
          bodyRoom,
        );
        for (let i = 0; i < chunks.length; i++) {
          out.push(fitTextNoColor(`${i === 0 ? rail : contIndent}${chunks[i]!}`, width, paint.noColor, { ellipsis: "…" }));
        }
      }
    }

    return out;
  };

  const result = member.cache.linesForRevision
    ? member.cache.linesForRevision(`ag-bash:${memberId}:${expanded ? "1" : "0"}`, member.outputRevision, cacheKey, compute)
    : member.cache.lines(cacheKey, compute);

  if (themeToken !== undefined && member.cache.active) {
    memo.steadyScope = member.cache;
    memo.steadyCmdRev = member.commandRevision;
    memo.steadyOutRev = member.outputRevision;
    memo.steadyStatus = member.status;
    memo.steadyWidth = width;
    memo.steadyExpanded = expanded;
    memo.steadyExpandKeys = expandKeys;
    memo.steadyNoColor = noColor;
    memo.steadyColorMode = colorMode;
    memo.steadyThemeToken = themeToken;
    memo.steadyGrammarEpoch = grammarEpoch;
    memo.steadyLines = result;
  } else {
    memo.steadyLines = undefined;
  }

  return result;
}

export function renderAntigravityBashGroup(
  group: BashGroup,
  expanded: boolean,
  theme: Theme,
  width: number,
  expandKeys: string,
): string[] {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0) return [];
  const members = group.members;
  if (members.length === 1) {
    const only = members[0]!;
    if (only.status === "pending") return [];
    return renderBashMember(only, expanded, theme, safeWidth, expandKeys);
  }

  let out: string[] | undefined;
  let renderedCount = 0;
  for (let i = 0; i < members.length; i++) {
    const member = members[i]!;
    if (member.status === "pending") continue;
    const rows = renderBashMember(member, expanded, theme, safeWidth, expandKeys);
    if (renderedCount === 0) {
      out = rows;
    } else {
      if (renderedCount === 1) out = out!.slice();
      out!.push("");
      for (let j = 0; j < rows.length; j++) out!.push(rows[j]!);
    }
    renderedCount++;
  }
  return out ?? [];
}
