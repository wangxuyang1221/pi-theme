import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import type { BashGroup, BashMember } from "../../../shared/ui/bash-groups.js";
import {
  cleanInlineText,
  cleanTerminalText,
  extractResultText,
} from "../../../shared/ui/explore-output.js";
import {
  fastVisibleWidth,
  normalizeWidth,
  wrapSingleLineFast,
  wrapTextWithAnsiFast,
} from "../../../shared/ui/layout.js";
import type { RenderCacheScope } from "../../../shared/ui/render-cache.js";
import { getEditSyntaxFingerprint, getHighlightGrammarEpoch } from "../../../shared/ui/syntax-palette.js";
import { getThemeMemoToken, getToolThemeFingerprint } from "../../../shared/ui/theme-fingerprint.js";
import { bashFailureStatus, type ToolStatus } from "../../../shared/ui/tool-status.js";
import {
  ELLIPSIS_OPT,
  agPaint,
  colorModeOf,
  fitTextNoColor,
  getPlainFgWrap,
  isNoColor,
  spaces,
  type AgPainter,
  type ColorMode,
} from "./palette.js";
import { agHeading, agRail, agRailWidth, agTruncationRow } from "./tool-grammar.js";

const COLLAPSED_TAIL_LINES = 3;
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

export interface StreamedBashOutput {
  readonly prefix: readonly string[];
  readonly prefixEnd: number;
  readonly suffix: readonly string[];
  readonly suffixEnd: number;
  readonly lineCount: number;
  readonly exitCode?: number;
  readonly fullOutputPath?: string;
  readonly fullOutputError?: string;
}

export interface BashIncrementalCleanCache {
  readonly rawPrefix: string;
  readonly collapsedPrefix: string[];
  readonly seenNonBlank: boolean;
  readonly lastWasBlank: boolean;
}

export interface IncrementalExpandedWrapCache {
  singleNoColor: boolean;
  singleColorMode: ColorMode;
  singleThemeToken: object | null | undefined;
  singleRail: string;
  singleSource: string[];
  singleWidth: number[];
  singleRow: string[];

  incWidth: number;
  incNoColor: boolean;
  incColorMode: ColorMode;
  incThemeToken: object | null | undefined;
  incRail: string;
  incRows: string[];
  incLineRowEnd: number[];
  incWrappedSource: string[];
}

export function createIncrementalExpandedWrapCache(): IncrementalExpandedWrapCache {
  return {
    singleNoColor: false,
    singleColorMode: "truecolor",
    singleThemeToken: undefined,
    singleRail: "",
    singleSource: [],
    singleWidth: [],
    singleRow: [],
    incWidth: -1,
    incNoColor: false,
    incColorMode: "truecolor",
    incThemeToken: undefined,
    incRail: "",
    incRows: [],
    incLineRowEnd: [],
    incWrappedSource: [],
  };
}

export function streamedLineAt(parsed: StreamedBashOutput, index: number): string {
  return index < parsed.prefixEnd
    ? parsed.prefix[index]!
    : parsed.suffix[index - parsed.prefixEnd]!;
}

function hasUnclosedEscapeInRange(text: string, start: number, end: number): boolean {
  let esc = text.indexOf("\x1b", start);
  while (esc !== -1 && esc < end) {
    if (esc + 1 >= end) return true;
    const next = text.charCodeAt(esc + 1);
    if (next === 0x5b) {
      let closed = false;
      for (let j = esc + 2; j < end; j++) {
        const c = text.charCodeAt(j);
        if (c === 0x6d || c === 0x47 || c === 0x4b || c === 0x48 || c === 0x4a) {
          esc = text.indexOf("\x1b", j + 1);
          closed = true;
          break;
        }
      }
      if (!closed) return true;
      continue;
    }
    if (next === 0x5d || next === 0x5f) {
      let closed = false;
      for (let j = esc + 2; j < end; j++) {
        const c = text.charCodeAt(j);
        if (c === 0x07) {
          esc = text.indexOf("\x1b", j + 1);
          closed = true;
          break;
        }
        if (c === 0x1b && j + 1 < end && text.charCodeAt(j + 1) === 0x5c) {
          esc = text.indexOf("\x1b", j + 2);
          closed = true;
          break;
        }
      }
      if (!closed) return true;
      continue;
    }
    esc = text.indexOf("\x1b", esc + 1);
  }
  return false;
}

function isBlankLine(line: string): boolean {
  const len = line.length;
  if (len === 0) return true;
  const first = line.charCodeAt(0);
  if (first > 0x20 && first < 0x7f) return false;
  return line.trim().length === 0;
}

function firstNonSpaceCode(line: string): number {
  const len = line.length;
  for (let i = 0; i < len; i++) {
    const c = line.charCodeAt(i);
    if (c !== 0x20 && c !== 0x09) return c;
  }
  return -1;
}

function appendCollapsedLines(
  target: string[],
  source: readonly string[],
  seenNonBlank: boolean,
  lastWasBlank: boolean,
): { seenNonBlank: boolean; lastWasBlank: boolean } {
  for (let i = 0; i < source.length; i++) {
    const line = source[i]!;
    const blank = isBlankLine(line);
    if (!seenNonBlank) {
      if (blank) continue;
      seenNonBlank = true;
      target.push(line);
      lastWasBlank = false;
    } else if (blank) {
      if (!lastWasBlank) {
        target.push(line);
        lastWasBlank = true;
      }
    } else {
      target.push(line);
      lastWasBlank = false;
    }
  }
  return { seenNonBlank, lastWasBlank };
}

function stripTrailingMetadata(
  prefix: readonly string[],
  suffix: readonly string[],
  fullOutputFromDetails?: string,
  fullOutputErrorFromDetails?: string,
): {
  prefixEnd: number;
  suffixEnd: number;
  exitCode?: number;
  fullOutputPath?: string;
  fullOutputError?: string;
} {
  let exitCode: number | undefined;
  let fullOutputPath = fullOutputFromDetails;
  let fullOutputError = fullOutputErrorFromDetails;
  const prefixLen = prefix.length;
  let totalEnd = prefixLen + suffix.length;

  while (totalEnd > 0) {
    const rawLine = totalEnd <= prefixLen ? prefix[totalEnd - 1]! : suffix[totalEnd - 1 - prefixLen]!;
    if (isBlankLine(rawLine)) {
      totalEnd--;
      continue;
    }
    const lead = firstNonSpaceCode(rawLine);
    // All recognized metadata footers begin with "Command " (0x43) or "[Showing lines " (0x5b).
    if (lead !== 0x43 && lead !== 0x5b) {
      break;
    }
    const tail = rawLine.trim();
    if (lead === 0x43) {
      const exitMatch = EXIT_CODE_RE.exec(tail);
      if (exitMatch) {
        exitCode = Number(exitMatch[1]);
        totalEnd--;
        continue;
      }
      if (TIMEOUT_RE.test(tail) || ABORTED_RE.test(tail)) {
        totalEnd--;
        continue;
      }
    } else {
      const showingMatch = SHOWING_LINES_RE.exec(tail);
      if (showingMatch) {
        fullOutputPath ??= showingMatch[1]!.trim();
        totalEnd--;
        continue;
      }
      const saveErrMatch = SAVE_ERROR_RE.exec(tail);
      if (saveErrMatch) {
        fullOutputError ??= saveErrMatch[1]!.trim();
        totalEnd--;
        continue;
      }
    }
    break;
  }

  return {
    prefixEnd: totalEnd < prefixLen ? totalEnd : prefixLen,
    suffixEnd: totalEnd > prefixLen ? totalEnd - prefixLen : 0,
    exitCode,
    fullOutputPath,
    fullOutputError,
  };
}

const EMPTY_STRING_ARRAY: readonly string[] = [];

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
  if (!cleaned) {
    return {
      lines: [],
      exitCode: undefined,
      fullOutputPath: fullOutputFromDetails,
      fullOutputError: fullOutputErrorFromDetails,
    };
  }
  const collapsed: string[] = [];
  appendCollapsedLines(collapsed, cleaned.split("\n"), false, false);
  const { prefixEnd, exitCode, fullOutputPath, fullOutputError } = stripTrailingMetadata(
    collapsed,
    EMPTY_STRING_ARRAY,
    fullOutputFromDetails,
    fullOutputErrorFromDetails,
  );
  if (prefixEnd < collapsed.length) collapsed.length = prefixEnd;
  return { lines: collapsed, exitCode, fullOutputPath, fullOutputError };
}

/**
 * Truly O(delta) streaming parser: cleans and splits ONLY newly appended delta
 * bytes without building a growing `cleanedPrefix` ConsString rope or copying
 * the prefix line array on chunks that do not end with a newline.
 */
export function parseBashOutputStreaming(
  raw: string,
  prev: BashIncrementalCleanCache | undefined,
  prevLineCount: number,
  mutable: boolean,
  fullOutputFromDetails?: string,
  fullOutputErrorFromDetails?: string,
): { parsed: StreamedBashOutput; cache?: BashIncrementalCleanCache; stablePrefixCount: number } {
  if (!raw) {
    return {
      parsed: {
        prefix: EMPTY_STRING_ARRAY,
        prefixEnd: 0,
        suffix: EMPTY_STRING_ARRAY,
        suffixEnd: 0,
        lineCount: 0,
        exitCode: undefined,
        fullOutputPath: fullOutputFromDetails,
        fullOutputError: fullOutputErrorFromDetails,
      },
      cache: undefined,
      stablePrefixCount: 0,
    };
  }

  let collapsedPrefix: string[];
  let seenNonBlank: boolean;
  let lastWasBlank: boolean;
  let nextRawPrefix: string;
  let unchangedPrefixBound = 0;
  let suffixText: string;

  const extendsPrev = prev !== undefined
    && prev.rawPrefix.length > 0
    && raw.length >= prev.rawPrefix.length
    && raw.startsWith(prev.rawPrefix);

  if (extendsPrev) {
    const prevRawLen = prev.rawPrefix.length;
    unchangedPrefixBound = prev.collapsedPrefix.length;
    if (raw.length === prevRawLen) {
      collapsedPrefix = prev.collapsedPrefix;
      seenNonBlank = prev.seenNonBlank;
      lastWasBlank = prev.lastWasBlank;
      nextRawPrefix = prev.rawPrefix;
      suffixText = "";
    } else {
      const lastNl = raw.lastIndexOf("\n");
      if (lastNl >= prevRawLen && !hasUnclosedEscapeInRange(raw, prevRawLen, lastNl + 1)) {
        const addedClean = cleanTerminalText(raw.slice(prevRawLen, lastNl + 1));
        if (addedClean.endsWith("\n")) {
          collapsedPrefix = mutable ? prev.collapsedPrefix : prev.collapsedPrefix.slice();
          const addedLines = addedClean.slice(0, -1).split("\n");
          const nextState = appendCollapsedLines(collapsedPrefix, addedLines, prev.seenNonBlank, prev.lastWasBlank);
          seenNonBlank = nextState.seenNonBlank;
          lastWasBlank = nextState.lastWasBlank;
          nextRawPrefix = raw.slice(0, lastNl + 1);
          suffixText = lastNl + 1 < raw.length ? cleanTerminalText(raw.slice(lastNl + 1)) : "";
        } else {
          collapsedPrefix = prev.collapsedPrefix;
          seenNonBlank = prev.seenNonBlank;
          lastWasBlank = prev.lastWasBlank;
          nextRawPrefix = prev.rawPrefix;
          suffixText = cleanTerminalText(raw.slice(prevRawLen));
        }
      } else {
        collapsedPrefix = prev.collapsedPrefix;
        seenNonBlank = prev.seenNonBlank;
        lastWasBlank = prev.lastWasBlank;
        nextRawPrefix = prev.rawPrefix;
        suffixText = cleanTerminalText(raw.slice(prevRawLen));
      }
    }
  } else {
    const lastNl = raw.lastIndexOf("\n");
    if (lastNl >= 0 && !hasUnclosedEscapeInRange(raw, 0, lastNl + 1)) {
      const prefixClean = cleanTerminalText(raw.slice(0, lastNl + 1));
      if (prefixClean.endsWith("\n")) {
        collapsedPrefix = [];
        const nextState = appendCollapsedLines(collapsedPrefix, prefixClean.slice(0, -1).split("\n"), false, false);
        seenNonBlank = nextState.seenNonBlank;
        lastWasBlank = nextState.lastWasBlank;
        nextRawPrefix = raw.slice(0, lastNl + 1);
        suffixText = lastNl + 1 < raw.length ? cleanTerminalText(raw.slice(lastNl + 1)) : "";
      } else {
        collapsedPrefix = [];
        seenNonBlank = false;
        lastWasBlank = false;
        nextRawPrefix = "";
        suffixText = cleanTerminalText(raw);
      }
    } else {
      collapsedPrefix = [];
      seenNonBlank = false;
      lastWasBlank = false;
      nextRawPrefix = "";
      suffixText = cleanTerminalText(raw);
    }
  }

  let collapsedSuffix: readonly string[];
  if (suffixText.length === 0) {
    collapsedSuffix = EMPTY_STRING_ARRAY;
  } else if (!suffixText.includes("\n")) {
    if (isBlankLine(suffixText)) {
      collapsedSuffix = EMPTY_STRING_ARRAY;
    } else {
      collapsedSuffix = [suffixText];
    }
  } else {
    const tmp: string[] = [];
    appendCollapsedLines(tmp, suffixText.split("\n"), seenNonBlank, lastWasBlank);
    collapsedSuffix = tmp;
  }

  const { prefixEnd, suffixEnd, exitCode, fullOutputPath, fullOutputError } = stripTrailingMetadata(
    collapsedPrefix,
    collapsedSuffix,
    fullOutputFromDetails,
    fullOutputErrorFromDetails,
  );

  const stablePrefixCount = Math.min(prevLineCount, unchangedPrefixBound, prefixEnd);
  return {
    parsed: {
      prefix: collapsedPrefix,
      prefixEnd,
      suffix: collapsedSuffix,
      suffixEnd,
      lineCount: prefixEnd + suffixEnd,
      exitCode,
      fullOutputPath,
      fullOutputError,
    },
    cache: nextRawPrefix.length > 0
      ? {
          rawPrefix: nextRawPrefix,
          collapsedPrefix,
          seenNonBlank,
          lastWasBlank,
        }
      : undefined,
    stablePrefixCount,
  };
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
  const { parsed, cache } = parseBashOutputStreaming(
    raw,
    prev,
    0,
    false,
    fullOutputFromDetails,
    fullOutputErrorFromDetails,
  );
  let lines: string[];
  if (parsed.suffixEnd === 0) {
    lines = parsed.prefix.slice(0, parsed.prefixEnd);
  } else {
    lines = new Array<string>(parsed.lineCount);
    for (let i = 0; i < parsed.prefixEnd; i++) lines[i] = parsed.prefix[i]!;
    for (let i = 0; i < parsed.suffixEnd; i++) lines[parsed.prefixEnd + i] = parsed.suffix[i]!;
  }
  return {
    parsed: {
      lines,
      exitCode: parsed.exitCode,
      fullOutputPath: parsed.fullOutputPath,
      fullOutputError: parsed.fullOutputError,
    },
    cache,
  };
}

/**
 * Render expanded bash/PowerShell lines incrementally in O(delta) per streaming
 * chunk at fixed width while reusing width-independent single-line styling across
 * resizes (`120 -> 100 -> 80`).
 */
export function renderExpandedLinesIncremental(
  wrapState: IncrementalExpandedWrapCache,
  parsed: StreamedBashOutput,
  stablePrefixCount: number,
  width: number,
  rail: string,
  railW: number,
  bodyRoom: number,
  paint: AgPainter,
  colorMode: ColorMode,
  themeToken: object | null | undefined,
): readonly string[] {
  const lineCount = parsed.lineCount;
  const noColor = paint.noColor;
  const exactRoomFits = width > railW && bodyRoom >= 2;
  const canReuseWrap = noColor || themeToken !== undefined;
  const effectiveToken = noColor ? null : themeToken;

  let outFgStart = "";
  let outFgEnd = "";
  let fastPlainFg = false;
  if (!noColor && themeToken) {
    const wrap = getPlainFgWrap(paint.theme, "toolOutput", themeToken);
    if (wrap && wrap.close === "\x1b[39m") {
      outFgStart = wrap.open;
      outFgEnd = wrap.close;
      fastPlainFg = true;
    }
  }

  const pushWrappedMultiLine = (target: string[], line: string): void => {
    // Multi-line plain-text fast path: wrap plain text (avoiding SGR tokenizer) whenever the
    // line has no trailing space that host wrapTextWithAnsi would retain before `\x1b[39m`.
    if (fastPlainFg && line.charCodeAt(line.length - 1) !== 0x20 && !line.includes("\x1b")) {
      const wrapped = wrapSingleLineFast(line, bodyRoom);
      const partCount = wrapped.length;
      if (partCount === 0) {
        target.push(exactRoomFits ? rail : fitTextNoColor(rail, width, false, ELLIPSIS_OPT));
        return;
      }
      const lastIdx = partCount - 1;
      for (let p = 0; p < partCount; p++) {
        const styled = p === lastIdx
          ? `${outFgStart}${wrapped[p]!}${outFgEnd}`
          : `${outFgStart}${wrapped[p]!}`;
        target.push(
          exactRoomFits
            ? `${rail}${styled}`
            : fitTextNoColor(`${rail}${styled}`, width, false, ELLIPSIS_OPT),
        );
      }
      return;
    }
    const painted = paint.fg("toolOutput", line);
    const wrapped = wrapSingleLineFast(painted, bodyRoom);
    const partCount = wrapped.length;
    if (partCount === 0) {
      target.push(exactRoomFits ? rail : fitTextNoColor(rail, width, noColor, ELLIPSIS_OPT));
      return;
    }
    for (let p = 0; p < partCount; p++) {
      const chunk = wrapped[p]!;
      target.push(
        exactRoomFits && (!noColor || !chunk.includes("\x1b"))
          ? `${rail}${chunk}`
          : fitTextNoColor(`${rail}${chunk}`, width, noColor, ELLIPSIS_OPT),
      );
    }
  };

  if (!canReuseWrap) {
    const out: string[] = [];
    const emptyRow = exactRoomFits ? rail : fitTextNoColor(rail, width, noColor, ELLIPSIS_OPT);
    for (let i = 0; i < lineCount; i++) {
      const line = streamedLineAt(parsed, i);
      if (line.length === 0) {
        out.push(emptyRow);
        continue;
      }
      if (exactRoomFits) {
        const plainW = fastVisibleWidth(line);
        if (plainW >= 0 && plainW <= bodyRoom) {
          out.push(`${rail}${paint.fg("toolOutput", line)}`);
          continue;
        }
      }
      pushWrappedMultiLine(out, line);
    }
    return out;
  }

  // Keep width-independent single-line styling across resizes whenever rail & theme match.
  if (
    wrapState.singleNoColor !== noColor
    || wrapState.singleThemeToken !== effectiveToken
    || wrapState.singleRail !== rail
    || (!noColor && effectiveToken === undefined && wrapState.singleColorMode !== colorMode)
  ) {
    wrapState.singleSource.length = 0;
    wrapState.singleWidth.length = 0;
    wrapState.singleRow.length = 0;
    wrapState.singleNoColor = noColor;
    wrapState.singleColorMode = colorMode;
    wrapState.singleThemeToken = effectiveToken;
    wrapState.singleRail = rail;
  }

  let reuseCount = 0;
  if (
    wrapState.incWidth !== width
    || wrapState.incNoColor !== noColor
    || wrapState.incThemeToken !== effectiveToken
    || wrapState.incRail !== rail
  ) {
    wrapState.incRows.length = 0;
    wrapState.incLineRowEnd.length = 0;
    wrapState.incWrappedSource.length = 0;
    wrapState.incWidth = width;
    wrapState.incNoColor = noColor;
    wrapState.incColorMode = colorMode;
    wrapState.incThemeToken = effectiveToken;
    wrapState.incRail = rail;
  } else {
    reuseCount = Math.min(stablePrefixCount, wrapState.incWrappedSource.length, lineCount);
    if (
      reuseCount > 0
      && (
        wrapState.incWrappedSource[reuseCount - 1] !== streamedLineAt(parsed, reuseCount - 1)
        || wrapState.incWrappedSource[0] !== streamedLineAt(parsed, 0)
      )
    ) {
      reuseCount = 0;
    }
    wrapState.incRows.length = reuseCount === 0 ? 0 : wrapState.incLineRowEnd[reuseCount - 1]!;
    wrapState.incLineRowEnd.length = reuseCount;
    wrapState.incWrappedSource.length = reuseCount;
  }

  const incRows = wrapState.incRows;
  const incLineRowEnd = wrapState.incLineRowEnd;
  const incWrappedSource = wrapState.incWrappedSource;
  const singleSource = wrapState.singleSource;
  const singleWidth = wrapState.singleWidth;
  const singleRow = wrapState.singleRow;
  const emptyRow = exactRoomFits ? rail : fitTextNoColor(rail, width, noColor, ELLIPSIS_OPT);

  for (let i = reuseCount; i < lineCount; i++) {
    const line = streamedLineAt(parsed, i);
    incWrappedSource.push(line);
    if (line.length === 0) {
      incRows.push(emptyRow);
      incLineRowEnd.push(incRows.length);
      continue;
    }

    if (exactRoomFits) {
      if (i < singleSource.length && singleSource[i] === line) {
        const cachedW = singleWidth[i]!;
        if (cachedW >= 0 && cachedW <= bodyRoom) {
          let row = singleRow[i]!;
          if (row.length === 0) {
            row = noColor
              ? `${rail}${line}`
              : fastPlainFg
                ? `${rail}${outFgStart}${line}${outFgEnd}`
                : `${rail}${paint.fg("toolOutput", line)}`;
            singleRow[i] = row;
          }
          incRows.push(row);
          incLineRowEnd.push(incRows.length);
          continue;
        }
        pushWrappedMultiLine(incRows, line);
        incLineRowEnd.push(incRows.length);
        continue;
      }

      const plainW = fastVisibleWidth(line);
      if (plainW >= 0 && plainW <= bodyRoom) {
        const row = noColor
          ? `${rail}${line}`
          : fastPlainFg
            ? `${rail}${outFgStart}${line}${outFgEnd}`
            : `${rail}${paint.fg("toolOutput", line)}`;
        singleSource[i] = line;
        singleWidth[i] = plainW;
        singleRow[i] = row;
        incRows.push(row);
        incLineRowEnd.push(incRows.length);
        continue;
      }
      singleSource[i] = line;
      singleWidth[i] = plainW;
      singleRow[i] = "";
    }

    pushWrappedMultiLine(incRows, line);
    incLineRowEnd.push(incRows.length);
  }

  return incRows;
}

interface BashMemberMemo {
  // Incremental output parsing cache (width- and theme-independent).
  parsedOutRev: number;
  parsedDetailsPath: string | undefined;
  parsedDetailsErr: string | undefined;
  parsed: StreamedBashOutput | undefined;
  parsedStablePrefixCount: number;
  cleanCache: BashIncrementalCleanCache | undefined;

  // Syntax-highlighted command cache (independent of outputRevision and width).
  cmdRev: number;
  cmdRaw: string;
  cmdExpanded: boolean;
  cmdNoColor: boolean;
  cmdSyntaxFp: string;
  cmdFirstStyled: string;
  cmdExtraStyled: readonly string[] | undefined;

  // Incremental expanded wrap & width-independent single-line cache.
  wrapState: IncrementalExpandedWrapCache;

  // O(1) steady-frame hit cache for unmodified real Theme instances / NO_COLOR.
  steadyScope: RenderCacheScope | undefined;
  steadyCmdRev: number;
  steadyOutRev: number;
  steadyStatus: ToolStatus | undefined;
  steadyWidth: number;
  steadyExpanded: boolean;
  steadyExpandKeys: string;
  steadyNoColor: boolean;
  steadyColorMode: ColorMode;
  steadyThemeToken: object | null | undefined;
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
      parsedStablePrefixCount: 0,
      cleanCache: undefined,
      cmdRev: -1,
      cmdRaw: "",
      cmdExpanded: false,
      cmdNoColor: false,
      cmdSyntaxFp: "",
      cmdFirstStyled: "",
      cmdExtraStyled: undefined,
      wrapState: createIncrementalExpandedWrapCache(),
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

function getParsedMemberOutput(memo: BashMemberMemo, member: BashMember): {
  parsed: StreamedBashOutput;
  stablePrefixCount: number;
} {
  const detailsPath = member.details?.fullOutputPath;
  const detailsErr = (member.details as { fullOutputError?: string } | undefined)?.fullOutputError;
  if (
    memo.parsed !== undefined
    && memo.parsedOutRev === member.outputRevision
    && memo.parsedDetailsPath === detailsPath
    && memo.parsedDetailsErr === detailsErr
  ) {
    return { parsed: memo.parsed, stablePrefixCount: memo.parsed.lineCount };
  }

  const rawText = extractResultText(member.content);
  const prevCount = memo.parsed ? memo.parsed.lineCount : 0;
  const { parsed, cache, stablePrefixCount } = parseBashOutputStreaming(
    rawText,
    memo.cleanCache,
    prevCount,
    true,
    detailsPath,
    detailsErr,
  );
  memo.parsedOutRev = member.outputRevision;
  memo.parsedDetailsPath = detailsPath;
  memo.parsedDetailsErr = detailsErr;
  memo.parsed = parsed;
  memo.parsedStablePrefixCount = stablePrefixCount;
  memo.cleanCache = cache;
  return { parsed, stablePrefixCount };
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
  const themeToken = noColor ? null : getThemeMemoToken(theme);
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
    && memo.steadyThemeToken === themeToken
    && memo.steadyGrammarEpoch === grammarEpoch
  ) {
    return memo.steadyLines;
  }

  const colorMode: ColorMode = noColor
    ? "truecolor"
    : (themeToken !== undefined && memo.steadyThemeToken === themeToken ? memo.steadyColorMode : colorModeOf(theme));
  const memberId = member.cache.identity(member);
  const themeFp = getToolThemeFingerprint(theme, { syntax: true });
  const cacheKey = `ag-bash\0${memberId}\0${member.commandRevision}\0${member.outputRevision}\0${member.status}\0${width}\0${expanded ? "1" : "0"}\0${expandKeys}\0${themeFp}`;

  const compute = (): string[] => {
    const paint = agPaint(theme);
    const rail = agRail(paint, width);
    const railW = agRailWidth(width);
    const bodyRoom = Math.max(1, width - railW);
    const { parsed, stablePrefixCount } = getParsedMemberOutput(memo, member);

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
    const heading = agHeading({
      paint,
      status,
      verb,
      target: firstStyled,
      meta,
      width,
      targetAlreadyStyled: !paint.noColor,
    });

    if (parsed.lineCount === 0) {
      const out: string[] = [heading];
      if (extraStyled) {
        for (let i = 0; i < extraStyled.length; i++) {
          out.push(fitTextNoColor(`    ${extraStyled[i]!}`, width, paint.noColor, ELLIPSIS_OPT));
        }
      }
      if (member.status !== "running" && member.status !== "pending") {
        out.push(fitTextNoColor(`${rail}${paint.fg("dim", "(no output)")}`, width, paint.noColor, ELLIPSIS_OPT));
      }
      return out;
    }

    if (!expanded) {
      const out: string[] = [heading];
      const hidden = Math.max(0, parsed.lineCount - COLLAPSED_TAIL_LINES);
      if (hidden > 0) {
        out.push(agTruncationRow(theme, width, hidden, hidden === 1 ? "line" : "lines", expandKeys));
      }
      const tailStart = Math.max(0, parsed.lineCount - COLLAPSED_TAIL_LINES);
      for (let i = tailStart; i < parsed.lineCount; i++) {
        out.push(fitTextNoColor(`${rail}${paint.fg("toolOutput", streamedLineAt(parsed, i))}`, width, paint.noColor, ELLIPSIS_OPT));
      }
      return out;
    }

    const bodyRows = renderExpandedLinesIncremental(
      memo.wrapState,
      parsed,
      stablePrefixCount,
      width,
      rail,
      railW,
      bodyRoom,
      paint,
      colorMode,
      themeToken,
    );

    if (!extraStyled && !parsed.fullOutputPath && !parsed.fullOutputError) {
      const bodyLen = bodyRows.length;
      const out = new Array<string>(1 + bodyLen);
      out[0] = heading;
      for (let i = 0; i < bodyLen; i++) out[i + 1] = bodyRows[i]!;
      return out;
    }

    const out: string[] = [heading];
    if (extraStyled) {
      for (let i = 0; i < extraStyled.length; i++) {
        out.push(fitTextNoColor(`    ${extraStyled[i]!}`, width, paint.noColor, ELLIPSIS_OPT));
      }
    }
    for (let i = 0; i < bodyRows.length; i++) {
      out.push(bodyRows[i]!);
    }

    const contIndent = railW === 4 ? "    " : railW === 2 ? "  " : spaces(railW);
    if (parsed.fullOutputPath) {
      const chunks = wrapTextWithAnsiFast(paint.fg("dim", `full output: ${parsed.fullOutputPath}`), bodyRoom);
      for (let i = 0; i < chunks.length; i++) {
        out.push(fitTextNoColor(`${i === 0 ? rail : contIndent}${chunks[i]!}`, width, paint.noColor, ELLIPSIS_OPT));
      }
    }
    if (parsed.fullOutputError) {
      const chunks = wrapTextWithAnsiFast(
        paint.fg("warning", `full output could not be saved: ${parsed.fullOutputError}`),
        bodyRoom,
      );
      for (let i = 0; i < chunks.length; i++) {
        out.push(fitTextNoColor(`${i === 0 ? rail : contIndent}${chunks[i]!}`, width, paint.noColor, ELLIPSIS_OPT));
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
