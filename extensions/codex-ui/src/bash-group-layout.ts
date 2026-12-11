import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import type { BashGroup, BashMember } from "../../../shared/ui/bash-groups.js";
import { sanitizeDiffSource } from "../../../shared/ui/diff-source.js";
import { cleanTerminalText as clean } from "../../../shared/ui/explore-output.js";
import {
  fastVisibleWidth,
  fitToWidth,
  measureVisibleWidth,
  normalizeWidth,
  paintForeground,
  wrapSingleLineFast,
  wrapTextWithAnsiFast,
} from "../../../shared/ui/layout.js";
import type { RenderCacheScope } from "../../../shared/ui/render-cache.js";
import { getEditSyntaxFingerprint, getHighlightGrammarEpoch } from "../../../shared/ui/syntax-palette.js";
import { getThemeMemoToken, getToolThemeFingerprint } from "../../../shared/ui/theme-fingerprint.js";
import { codexToolMarker, colorModeOf, isNoColor } from "./codex-palette.js";

const COMPACT_TAIL_LINES = 3;
const MAX_HIGHLIGHT_LINE_CHARS = 4096;
const MAX_WARNING_ERROR_CODEPOINTS = 256;
const ELLIPSIS_OPTIONS = { ellipsis: "…" } as const;

interface ParsedDiagnostic {
  kind: "short" | "extended";
  title?: { text: string; warning: boolean; exitCode?: string };
  bodyEnd: number;
}

interface ParsedFooter {
  kind: "path" | "error";
  rawValue: string;
  start: number;
  end: number;
  singleLine: boolean;
}

interface RawTail {
  diagnostic?: ParsedDiagnostic;
  footerAtEnd?: ParsedFooter;
  footerBeforeDiag?: ParsedFooter;
}

interface MemberAnalysis {
  diagnostic?: { text: string; warning: boolean; exitCode?: string };
  bodyEnd: number;
  stripFooter?: { start: number; end: number };
  emptySentinel: boolean;
  warning?: string;
}

interface PhysicalIncrementalState {
  rawPrefix: string;
  cleanPrefixLines: string[];
  lastReturnedSourceId: number;
}

interface ExpandedCaptureCache {
  bodyEnd: number;
  skipStart: number;
  skipEnd: number;
  captured: string[];
  lineWidths: Int32Array;
  maxFastWidth: number;
}

interface SourceMeta {
  sourceId: number;
  finalizedLen: number;
  prevSourceId?: number;
  unchangedPrefixLen: number;
}

interface CachedAnalysisEntry {
  source: string[];
  status: BashMember["status"];
  details: BashMember["details"];
  analysis: MemberAnalysis;
}

interface CachedCmdRender {
  memberId: number;
  commandRevision: number;
  headerMode: string;
  width: number;
  toolThemeKey: string;
  syntaxFp: string;
  lines: string[];
}

interface CompactCaptureCheckpoint {
  sourceId: number;
  finalizedLen: number;
  seenNonBlank: boolean;
  pendingBlankLine: string | undefined;
  shared: number;
  total: number;
  t0: string;
  t1: string;
  t2: string;
}

interface ExpandedStreamState {
  sourceId: number;
  finalizedLen: number;
  seenNonBlank: boolean;
  pendingBlankLine: string | undefined;
  shared: number;
  appliedShared: number;
  width: number;
  contentWidth: number;
  indent: string;
  themeToken: object | undefined;
  toolThemeKey: string;
  noColor: boolean;
  appearance: unknown;
  colorMode: "truecolor" | "256color";
  cpStyledLen: number;
  styledRows: readonly string[];
}

interface SteadyBashCache {
  width: number;
  expanded: boolean;
  toggleKeys: string;
  themeToken: object;
  appearance: unknown;
  colorMode: "truecolor" | "256color";
  noColor: boolean;
  grammarEpoch: "eager" | "full";
  memberCount: number;
  // Single-member fast-path fields (avoids array allocations for 1-member groups).
  m0?: BashMember;
  m0Scope?: RenderCacheScope;
  m0Status?: BashMember["status"];
  m0CmdRev: number;
  m0OutRev: number;
  m0Command?: string;
  m0Details?: BashMember["details"];
  m0FullPath?: unknown;
  m0FullError?: unknown;
  m0Truncated: boolean;
  // Multi-member snapshot arrays (only allocated when memberCount > 1).
  members?: readonly BashMember[];
  scopes?: readonly RenderCacheScope[];
  statuses?: readonly BashMember["status"][];
  cmdRevs?: readonly number[];
  outRevs?: readonly number[];
  commands?: readonly string[];
  details?: readonly BashMember["details"][];
  fullPaths?: readonly unknown[];
  fullErrors?: readonly unknown[];
  truncated?: readonly boolean[];
  lines: string[];
}

let nextPhysicalSourceId = 0;

const rawTails = new WeakMap<readonly string[], RawTail>();
const sourceMeta = new WeakMap<readonly string[], SourceMeta>();
const expandedCaptureCache = new WeakMap<readonly string[], ExpandedCaptureCache>();
const incrementalPhysical = new WeakMap<BashMember, PhysicalIncrementalState>();
const analysisCache = new WeakMap<BashMember, CachedAnalysisEntry>();
const commandRenderCache = new WeakMap<BashMember, { compact?: CachedCmdRender; expanded?: CachedCmdRender }>();
const compactCheckpointCache = new WeakMap<BashMember, CompactCaptureCheckpoint>();
const expandedStreamCache = new WeakMap<BashMember, ExpandedStreamState>();
const steadyBashCache = new WeakMap<BashGroup, SteadyBashCache>();

function releaseStreamingCaches(member: BashMember): void {
  incrementalPhysical.delete(member);
  compactCheckpointCache.delete(member);
  expandedStreamCache.delete(member);
}

/** Test inspection helper (tree-shaken from dist bundle) verifying streaming caches are released. */
export function hasStreamingBashCaches(member: BashMember): boolean {
  return incrementalPhysical.has(member) || compactCheckpointCache.has(member) || expandedStreamCache.has(member);
}

const EXIT_CODE_RE = /^Command exited with code (-?[1-9]\d*)$/u;
const TIMEOUT_RE = /^Command timed out after \d+(?:\.\d+)? seconds$/u;
const EXTENDED_TIMEOUT_RE = /^Command timed out after \d+(?:\.\d+)? seconds\. The shell exited with code -?\d+ after \d+(?:\.\d+)? seconds, but background processes it started kept writing output until the timeout\.$/u;
const FOOTER_RE = /^\[Showing (?:lines \d+-\d+ of \d+(?: \([^\n()]+ limit\))?|last [^\n()]+ of line \d+ \(line is [^\n()]+\))\. (Full output: |Could not save the full output: )([\s\S]*)\]$/u;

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

/**
 * Return -1 if `line.trim()` is empty; otherwise return `line.length - line.trimStart().length`
 * without allocating substrings for ASCII lines.
 */
function leadingWhitespaceLength(line: string): number {
  const len = line.length;
  let i = 0;
  while (i < len) {
    const c = line.charCodeAt(i);
    if (c === 0x20) {
      i++;
    } else if (c > 0x20 && c <= 0x7e) {
      return i;
    } else {
      const trimmedStart = line.trimStart();
      return trimmedStart.length === 0 ? -1 : len - trimmedStart.length;
    }
  }
  return -1;
}

function cleanWarningValue(text: string, maxCodePoints?: number): string {
  const sanitized = clean(sanitizeDiffSource(text))
    .replace(/[\r\n\u2028\u2029]+/gu, " ")
    .trim();
  if (!maxCodePoints || sanitized.length <= maxCodePoints) return sanitized;
  const points = Array.from(sanitized);
  return points.length > maxCodePoints ? `${points.slice(0, maxCodePoints).join("")}…` : sanitized;
}

function parseDiagnostic(lines: readonly string[]): ParsedDiagnostic | undefined {
  if (!lines.length) return undefined;
  const last = lines[lines.length - 1] ?? "";
  if (lines.length > 1 && lines[lines.length - 2] !== "") return undefined;
  const bodyEnd = Math.max(0, lines.length - 2);
  if (last === "Command aborted") return { kind: "short", title: { text: "Interrupted", warning: true }, bodyEnd };
  if (TIMEOUT_RE.test(last)) return { kind: "short", title: { text: `Error: ${last}`, warning: true }, bodyEnd };
  const exit = EXIT_CODE_RE.exec(last);
  if (exit) return { kind: "short", title: { text: `Error: Exit code ${exit[1]}`, warning: false, exitCode: exit[1] }, bodyEnd };
  if (last === "Command terminated without an exit code" || EXTENDED_TIMEOUT_RE.test(last)) {
    return { kind: "extended", bodyEnd };
  }
  return undefined;
}

function parseFooter(lines: readonly string[], limit: number): ParsedFooter | undefined {
  let end = limit;
  while (end > 0 && leadingWhitespaceLength(lines[end - 1]!) < 0) end--;
  if (end === 0 || !lines[end - 1]!.endsWith("]")) return undefined;
  for (let start = end - 1; start >= 0; start--) {
    const line = lines[start]!;
    if (!line.startsWith("[Showing ")) continue;
    if (start > 0 && leadingWhitespaceLength(lines[start - 1]!) >= 0) continue;
    const candidate = start === end - 1 ? line : lines.slice(start, end).join("\n");
    const match = FOOTER_RE.exec(candidate);
    if (!match) return undefined;
    return {
      kind: match[1] === "Full output: " ? "path" : "error",
      rawValue: match[2] ?? "",
      start,
      end,
      singleLine: start === end - 1,
    };
  }
  return undefined;
}

function extractRawTailLazy(getRawLines: () => readonly string[], cleanLines: readonly string[]): RawTail {
  if (!cleanLines.length) return {};
  const diagnostic = parseDiagnostic(cleanLines);
  const cleanFooterAtEnd = parseFooter(cleanLines, cleanLines.length);
  const cleanFooterBeforeDiag = diagnostic ? parseFooter(cleanLines, diagnostic.bodyEnd) : undefined;
  if (!diagnostic && !cleanFooterAtEnd) return {};

  let rawLinesCache: readonly string[] | undefined;
  const rawLines = (): readonly string[] => (rawLinesCache ??= getRawLines());
  let rawDiagCache: ParsedDiagnostic | undefined;
  let rawDiagComputed = false;
  const resolveFooter = (cleanFooter: ParsedFooter | undefined, beforeDiag: boolean): ParsedFooter | undefined => {
    if (!cleanFooter) return undefined;
    const raw = rawLines();
    let rawLimit = raw.length;
    if (beforeDiag) {
      if (!rawDiagComputed) {
        rawDiagCache = parseDiagnostic(raw);
        rawDiagComputed = true;
      }
      if (rawDiagCache) rawLimit = rawDiagCache.bodyEnd;
    }
    const rawFooter = parseFooter(raw, rawLimit);
    if (!rawFooter || rawFooter.kind !== cleanFooter.kind) return undefined;
    return {
      kind: cleanFooter.kind,
      rawValue: rawFooter.rawValue,
      start: cleanFooter.start,
      end: cleanFooter.end,
      singleLine: cleanFooter.singleLine && rawFooter.singleLine,
    };
  };

  const footerAtEnd = resolveFooter(cleanFooterAtEnd, false);
  const footerBeforeDiag = diagnostic ? resolveFooter(cleanFooterBeforeDiag, true) : undefined;
  return { diagnostic, footerAtEnd, footerBeforeDiag };
}

function cachedLines(member: BashMember, slotKind: "command" | "output", revision: number, key: string, compute: () => string[]): string[] {
  const cache = member.cache;
  if (cache.linesForRevision) {
    return cache.linesForRevision(`bash-${slotKind}\0${cache.identity(member)}`, revision, key, compute);
  }
  return cache.lines(key, compute);
}

function physical(member: BashMember): string[] {
  const cache = member.cache;
  const key = `group-clean\0${cache.identity(member)}\0${member.outputRevision}`;
  return cachedLines(member, "output", member.outputRevision, key, () => {
    const content = member.content;
    if (!content || content.length === 0) {
      incrementalPhysical.delete(member);
      const empty: string[] = [];
      rawTails.set(empty, {});
      return empty;
    }

    let firstText: string | undefined;
    let multiBlocks: string[] | undefined;
    for (let i = 0; i < content.length; i++) {
      const block = content[i]!;
      if (block.type !== "text") continue;
      const text = block.text;
      if (typeof text !== "string") continue;
      if (firstText === undefined) {
        firstText = text;
      } else {
        if (!multiBlocks) multiBlocks = [firstText];
        multiBlocks.push(text);
      }
    }

    if (firstText === undefined) {
      incrementalPhysical.delete(member);
      const empty: string[] = [];
      rawTails.set(empty, {});
      return empty;
    }

    if (!multiBlocks) {
      if (firstText.length === 0) {
        incrementalPhysical.delete(member);
        const empty: string[] = [];
        rawTails.set(empty, {});
        return empty;
      }

      const prev = incrementalPhysical.get(member);
      if (
        prev !== undefined
        && prev.rawPrefix.length > 0
        && firstText.length >= prev.rawPrefix.length
        && firstText.startsWith(prev.rawPrefix)
      ) {
        const suffix = firstText.slice(prev.rawPrefix.length);
        const cleanSuffix = clean(suffix);
        const suffixCleanLines = cleanSuffix.split("\n");
        const prevFinalizedLen = prev.cleanPrefixLines.length;
        const prevSourceId = prev.lastReturnedSourceId;
        const lines = new Array<string>(prevFinalizedLen + suffixCleanLines.length);
        for (let i = 0; i < prevFinalizedLen; i++) lines[i] = prev.cleanPrefixLines[i]!;
        for (let i = 0; i < suffixCleanLines.length; i++) lines[prevFinalizedLen + i] = suffixCleanLines[i]!;

        rawTails.set(lines, extractRawTailLazy(() => firstText.split("\n"), lines));

        const lastNlInSuffix = suffix.lastIndexOf("\n");
        if (lastNlInSuffix >= 0 && !hasUnclosedEscapeInRange(suffix, 0, lastNlInSuffix + 1)) {
          prev.rawPrefix = firstText.slice(0, prev.rawPrefix.length + lastNlInSuffix + 1);
          for (let i = 0; i < suffixCleanLines.length - 1; i++) prev.cleanPrefixLines.push(suffixCleanLines[i]!);
        }
        const sourceId = ++nextPhysicalSourceId;
        prev.lastReturnedSourceId = sourceId;
        const finalizedLen = prev.cleanPrefixLines.length;
        if (member.status !== "running" && member.status !== "pending") {
          incrementalPhysical.delete(member);
        }
        sourceMeta.set(lines, {
          sourceId,
          finalizedLen,
          prevSourceId,
          unchangedPrefixLen: prevFinalizedLen,
        });
        return lines;
      }

      const cleanText = clean(firstText);
      const lines = cleanText ? cleanText.split("\n") : [];
      rawTails.set(lines, extractRawTailLazy(() => firstText.split("\n"), lines));

      if (member.status === "running" || member.status === "pending") {
        const lastNl = firstText.lastIndexOf("\n");
        if (lastNl >= 0 && lines.length > 0 && !hasUnclosedEscapeInRange(firstText, 0, lastNl + 1)) {
          const cleanPrefixLines = lines.slice(0, lines.length - 1);
          const sourceId = ++nextPhysicalSourceId;
          incrementalPhysical.set(member, {
            rawPrefix: firstText.slice(0, lastNl + 1),
            cleanPrefixLines,
            lastReturnedSourceId: sourceId,
          });
          sourceMeta.set(lines, {
            sourceId,
            finalizedLen: cleanPrefixLines.length,
            unchangedPrefixLen: 0,
          });
        } else {
          incrementalPhysical.delete(member);
        }
      } else {
        incrementalPhysical.delete(member);
      }
      return lines;
    }

    incrementalPhysical.delete(member);
    const rawText = multiBlocks.join("\n");
    const cleanBlocks = new Array<string>(multiBlocks.length);
    for (let i = 0; i < multiBlocks.length; i++) cleanBlocks[i] = clean(multiBlocks[i]!);
    const cleanText = cleanBlocks.join("\n");
    const lines = cleanText ? cleanText.split("\n") : [];
    rawTails.set(lines, extractRawTailLazy(() => (rawText ? rawText.split("\n") : []), lines));
    return lines;
  });
}

function formatWarning(kind: "path" | "error" | "unavailable", rawValue = ""): string {
  if (kind === "path") {
    const cleaned = cleanWarningValue(rawValue);
    return cleaned ? `Truncated capture · ${cleaned}` : "Truncated capture · full output unavailable";
  }
  if (kind === "error") {
    const cleaned = cleanWarningValue(rawValue, MAX_WARNING_ERROR_CODEPOINTS);
    return cleaned ? `Truncated capture · Could not save the full output: ${cleaned}` : "Truncated capture · full output unavailable";
  }
  return "Truncated capture · full output unavailable";
}

function analyze(member: BashMember): MemberAnalysis {
  const source = physical(member);
  const cached = analysisCache.get(member);
  if (
    cached !== undefined
    && cached.source === source
    && cached.status === member.status
    && cached.details === member.details
  ) {
    return cached.analysis;
  }

  const tail = rawTails.get(source);
  const failed = member.status === "failed";
  const parsedDiag = failed ? tail?.diagnostic : undefined;
  const diagnostic = parsedDiag?.kind === "short" ? parsedDiag.title : undefined;
  const bodyEnd = parsedDiag?.kind === "short" ? parsedDiag.bodyEnd : source.length;
  const candidate = parsedDiag ? tail?.footerBeforeDiag : tail?.footerAtEnd;

  const details = member.details;
  const pathRaw = typeof details?.fullOutputPath === "string" ? details.fullOutputPath : undefined;
  const pathClean = pathRaw !== undefined ? cleanWarningValue(pathRaw) : "";
  const errorRaw = typeof details?.fullOutputError === "string" ? details.fullOutputError : undefined;
  const errorClean = errorRaw !== undefined ? cleanWarningValue(errorRaw, MAX_WARNING_ERROR_CODEPOINTS) : "";
  const truncatedFlag = details?.truncation?.truncated === true;

  let warning: string | undefined;
  let stripFooter: { start: number; end: number } | undefined;
  const canStrip = member.status !== "running";

  if (pathClean) {
    warning = `Truncated capture · ${pathClean}`;
    if (canStrip && candidate && candidate.kind === "path" && candidate.rawValue === pathRaw) {
      stripFooter = { start: candidate.start, end: candidate.end };
    }
  } else if (errorClean) {
    warning = `Truncated capture · Could not save the full output: ${errorClean}`;
    if (canStrip && candidate && candidate.kind === "error" && candidate.rawValue === errorRaw) {
      stripFooter = { start: candidate.start, end: candidate.end };
    }
  } else if (truncatedFlag || Boolean(pathRaw?.trim()) || Boolean(errorRaw?.trim())) {
    if (canStrip && candidate) {
      const matchedRaw = (pathRaw !== undefined && candidate.kind === "path" && candidate.rawValue === pathRaw)
        || (errorRaw !== undefined && candidate.kind === "error" && candidate.rawValue === errorRaw);
      if (matchedRaw) {
        warning = "Truncated capture · full output unavailable";
        stripFooter = { start: candidate.start, end: candidate.end };
      } else if (truncatedFlag && pathRaw === undefined && errorRaw === undefined && candidate.singleLine) {
        warning = formatWarning(candidate.kind, candidate.rawValue);
        stripFooter = { start: candidate.start, end: candidate.end };
      } else {
        warning = "Truncated capture · full output unavailable";
      }
    } else {
      warning = "Truncated capture · full output unavailable";
    }
  } else if (failed && canStrip && candidate?.singleLine) {
    warning = formatWarning(candidate.kind, candidate.rawValue);
    stripFooter = { start: candidate.start, end: candidate.end };
  }

  const emptySentinel = !diagnostic && member.status === "completed" && source.length === 1 && source[0] === "(no output)";
  const analysis: MemberAnalysis = { diagnostic, bodyEnd, stripFooter, emptySentinel, warning };
  analysisCache.set(member, { source, status: member.status, details: member.details, analysis });
  return analysis;
}

/**
 * Single-pass (and O(delta) incremental during streaming) compact capture equivalent to
 * `dedent(collapseBlankRuns(trimBlankEdges(sliced)))`, keeping only total line count and
 * the dedented last `COMPACT_TAIL_LINES` lines.
 */
function captureCompactEncoded(member: BashMember, analysis: MemberAnalysis): string[] {
  if (analysis.emptySentinel) return ["0"];
  const source = physical(member);
  const bodyEnd = analysis.bodyEnd;
  const skipStart = analysis.stripFooter ? analysis.stripFooter.start : bodyEnd;
  const skipEnd = analysis.stripFooter ? analysis.stripFooter.end : bodyEnd;

  let seenNonBlank = false;
  let pendingBlankLine: string | undefined;
  let shared = Infinity;
  let total = 0;
  let t0 = "";
  let t1 = "";
  let t2 = "";
  let startIdx = 0;

  const meta = sourceMeta.get(source);
  const canCheckpoint = !analysis.stripFooter && meta !== undefined && meta.finalizedLen > 0 && meta.finalizedLen <= bodyEnd;
  if (!analysis.stripFooter && meta !== undefined) {
    const cp = compactCheckpointCache.get(member);
    if (
      cp !== undefined
      && meta.prevSourceId === cp.sourceId
      && meta.unchangedPrefixLen === cp.finalizedLen
      && bodyEnd >= cp.finalizedLen
    ) {
      seenNonBlank = cp.seenNonBlank;
      pendingBlankLine = cp.pendingBlankLine;
      shared = cp.shared;
      total = cp.total;
      t0 = cp.t0;
      t1 = cp.t1;
      t2 = cp.t2;
      startIdx = cp.finalizedLen;
    }
  }

  const pushTail = (line: string): void => {
    total++;
    t0 = t1;
    t1 = t2;
    t2 = line;
  };

  const scanRange = (from: number, to: number): void => {
    for (let i = from; i < to; i++) {
      const line = source[i]!;
      const indent = leadingWhitespaceLength(line);
      if (indent < 0) {
        if (seenNonBlank && pendingBlankLine === undefined) {
          pendingBlankLine = line;
        }
        continue;
      }
      if (!seenNonBlank) {
        seenNonBlank = true;
      } else if (pendingBlankLine !== undefined) {
        pushTail(pendingBlankLine);
        pendingBlankLine = undefined;
      }
      if (indent < shared) shared = indent;
      pushTail(line);
    }
  };

  if (analysis.stripFooter) {
    scanRange(0, skipStart);
    scanRange(skipEnd, bodyEnd);
    compactCheckpointCache.delete(member);
  } else if (canCheckpoint) {
    const cpLen = meta.finalizedLen;
    if (startIdx < cpLen) scanRange(startIdx, cpLen);
    if (member.status === "running" || member.status === "pending") {
      compactCheckpointCache.set(member, {
        sourceId: meta.sourceId,
        finalizedLen: cpLen,
        seenNonBlank,
        pendingBlankLine,
        shared,
        total,
        t0,
        t1,
        t2,
      });
    } else {
      compactCheckpointCache.delete(member);
    }
    if (cpLen < bodyEnd) scanRange(cpLen, bodyEnd);
  } else {
    scanRange(startIdx, bodyEnd);
    compactCheckpointCache.delete(member);
  }

  if (total === 0) return ["0"];
  const keep = total < COMPACT_TAIL_LINES ? total : COMPACT_TAIL_LINES;
  const out = new Array<string>(1 + keep);
  out[0] = String(total);
  const shouldDedent = shared > 0 && Number.isFinite(shared);
  if (keep === 1) {
    out[1] = shouldDedent ? t2.slice(shared) : t2;
  } else if (keep === 2) {
    out[1] = shouldDedent ? t1.slice(shared) : t1;
    out[2] = shouldDedent ? t2.slice(shared) : t2;
  } else {
    out[1] = shouldDedent ? t0.slice(shared) : t0;
    out[2] = shouldDedent ? t1.slice(shared) : t1;
    out[3] = shouldDedent ? t2.slice(shared) : t2;
  }
  return out;
}

/** Resolve exact affine `theme.fg("dim", s) === dimStart + s + dimEnd` for unmodified Theme/Proxy. */
function resolveDimParts(
  theme: Theme,
  themeToken: object | undefined,
): { fast: true; start: string; end: string } | { fast: false; start: string; end: string } {
  if (themeToken !== undefined) {
    const sample = theme.fg("dim", "\0");
    const idx = sample.indexOf("\0");
    if (idx >= 0 && sample.indexOf("\0", idx + 1) === -1) {
      return { fast: true, start: sample.slice(0, idx), end: sample.slice(idx + 1) };
    }
  }
  return { fast: false, start: "", end: "" };
}

function appendStyledExpandedLine(
  out: string[],
  line: string,
  contentWidth: number,
  firstPrefix: string,
  contPrefix: string,
  dimFast: boolean,
  dimStart: string,
  dimEnd: string,
  firstDimStart: string,
  contDimStart: string,
  theme: Theme,
): void {
  const fastW = fastVisibleWidth(line);
  if (fastW >= 0 && fastW <= contentWidth) {
    const isFirst = out.length === 0;
    if (dimFast) {
      out.push(`${isFirst ? firstDimStart : contDimStart}${line}${dimEnd}`);
    } else {
      out.push((isFirst ? firstPrefix : contPrefix) + theme.fg("dim", line));
    }
    return;
  }
  const chunks = wrapSingleLineFast(line, contentWidth);
  for (let k = 0; k < chunks.length; k++) {
    const seg = chunks[k]!;
    const isFirst = out.length === 0;
    const segW = fastVisibleWidth(seg);
    const fitted = segW >= 0 && segW <= contentWidth ? seg : fitToWidth(seg, contentWidth, ELLIPSIS_OPTIONS);
    if (dimFast) {
      out.push(`${isFirst ? firstDimStart : contDimStart}${fitted}${dimEnd}`);
    } else {
      out.push((isFirst ? firstPrefix : contPrefix) + theme.fg("dim", fitted));
    }
  }
}

/**
 * Fused capture + wrap + style for expanded bash output with O(delta) incremental streaming reuse.
 * Whenever streaming appends lines without changing shared dedent, already-wrapped and styled
 * prefix rows are copied verbatim and only newly appended suffix lines are scanned/styled.
 */
function renderExpandedOutput(
  member: BashMember,
  analysis: MemberAnalysis,
  theme: Theme,
  width: number,
  indent: string,
  contentWidth: number,
  toolThemeKey: string,
  themeToken: object | undefined,
  noColor: boolean,
  appearance: unknown,
  colorMode: "truecolor" | "256color",
): string[] {
  const firstPrefix = indent ? theme.fg("dim", "  └ ") : "";
  const contPrefix = indent ? theme.fg("dim", indent) : "";
  const emptyLabel = member.status === "running" || member.status === "pending" ? "Running…" : "(no output)";

  if (analysis.emptySentinel) {
    expandedStreamCache.delete(member);
    return [firstPrefix + theme.fg("dim", fitToWidth(emptyLabel, contentWidth, ELLIPSIS_OPTIONS))];
  }

  const source = physical(member);
  const bodyEnd = analysis.bodyEnd;
  const meta = sourceMeta.get(source);
  const dim = resolveDimParts(theme, themeToken);
  const firstDimStart = dim.fast ? firstPrefix + dim.start : "";
  const contDimStart = dim.fast ? contPrefix + dim.start : "";

  // Fast O(delta) incremental path when streaming appends onto an unchanged finalized prefix.
  if (!analysis.stripFooter && meta !== undefined) {
    const prev = expandedStreamCache.get(member);
    if (
      prev !== undefined
      && prev.cpStyledLen >= 1
      && meta.prevSourceId === prev.sourceId
      && meta.unchangedPrefixLen === prev.finalizedLen
      && bodyEnd >= prev.finalizedLen
      && prev.width === width
      && prev.contentWidth === contentWidth
      && prev.indent === indent
      && prev.noColor === noColor
      && prev.appearance === appearance
      && prev.colorMode === colorMode
      && (themeToken !== undefined
        ? prev.themeToken === themeToken
        : prev.themeToken === undefined && prev.toolThemeKey === toolThemeKey)
    ) {
      let seenNonBlank = prev.seenNonBlank;
      let pendingBlankLine = prev.pendingBlankLine;
      let shared = prev.shared;
      const tailRaw: string[] = [];

      const scanTail = (from: number, to: number): void => {
        for (let i = from; i < to; i++) {
          const line = source[i]!;
          const lineIndent = leadingWhitespaceLength(line);
          if (lineIndent < 0) {
            if (seenNonBlank && pendingBlankLine === undefined) pendingBlankLine = line;
            continue;
          }
          if (!seenNonBlank) {
            seenNonBlank = true;
          } else if (pendingBlankLine !== undefined) {
            tailRaw.push(pendingBlankLine);
            pendingBlankLine = undefined;
          }
          if (lineIndent < shared) shared = lineIndent;
          tailRaw.push(line);
        }
      };

      const nextFinalizedLen = meta.finalizedLen <= bodyEnd ? meta.finalizedLen : 0;
      let nextCpTailCount = 0;
      let nextCpSeenNonBlank = seenNonBlank;
      let nextCpPendingBlank = pendingBlankLine;
      let nextCpShared = shared;

      if (nextFinalizedLen > 0) {
        if (prev.finalizedLen < nextFinalizedLen) scanTail(prev.finalizedLen, nextFinalizedLen);
        nextCpTailCount = tailRaw.length;
        nextCpSeenNonBlank = seenNonBlank;
        nextCpPendingBlank = pendingBlankLine;
        nextCpShared = shared;
        if (nextFinalizedLen < bodyEnd) scanTail(nextFinalizedLen, bodyEnd);
      } else {
        scanTail(prev.finalizedLen, bodyEnd);
      }

      if (shared === prev.appliedShared) {
        const shouldDedent = shared > 0 && Number.isFinite(shared);
        const out = prev.styledRows.slice(0, prev.cpStyledLen);
        let nextCpStyledLen = prev.cpStyledLen;
        for (let i = 0; i < tailRaw.length; i++) {
          const rawLine = tailRaw[i]!;
          const line = shouldDedent ? rawLine.slice(shared) : rawLine;
          appendStyledExpandedLine(
            out,
            line,
            contentWidth,
            firstPrefix,
            contPrefix,
            dim.fast,
            dim.start,
            dim.end,
            firstDimStart,
            contDimStart,
            theme,
          );
          if (i + 1 === nextCpTailCount) {
            nextCpStyledLen = out.length;
          }
        }
        if ((member.status === "running" || member.status === "pending") && nextFinalizedLen > 0 && nextCpStyledLen >= 1) {
          expandedStreamCache.set(member, {
            sourceId: meta.sourceId,
            finalizedLen: nextFinalizedLen,
            seenNonBlank: nextCpSeenNonBlank,
            pendingBlankLine: nextCpPendingBlank,
            shared: nextCpShared,
            appliedShared: shared,
            width,
            contentWidth,
            indent,
            themeToken,
            toolThemeKey,
            noColor,
            appearance,
            colorMode,
            cpStyledLen: nextCpStyledLen,
            styledRows: out,
          });
        } else {
          expandedStreamCache.delete(member);
        }
        return out;
      }
    }
  }

  // Width-independent cached capture + measured widths for resizes and theme switches on settled/same-source output.
  const skipStart = analysis.stripFooter ? analysis.stripFooter.start : bodyEnd;
  const skipEnd = analysis.stripFooter ? analysis.stripFooter.end : bodyEnd;
  const cachedCap = expandedCaptureCache.get(source);
  if (
    cachedCap !== undefined
    && cachedCap.bodyEnd === bodyEnd
    && cachedCap.skipStart === skipStart
    && cachedCap.skipEnd === skipEnd
  ) {
    const capLines = cachedCap.captured;
    const len = capLines.length;
    if (len === 0) {
      return [firstPrefix + theme.fg("dim", fitToWidth(emptyLabel, contentWidth, ELLIPSIS_OPTIONS))];
    }
    if (cachedCap.maxFastWidth >= 0 && cachedCap.maxFastWidth <= contentWidth) {
      const out = new Array<string>(len);
      if (dim.fast) {
        out[0] = `${firstDimStart}${capLines[0]!}${dim.end}`;
        for (let i = 1; i < len; i++) out[i] = `${contDimStart}${capLines[i]!}${dim.end}`;
      } else {
        out[0] = firstPrefix + theme.fg("dim", capLines[0]!);
        for (let i = 1; i < len; i++) out[i] = contPrefix + theme.fg("dim", capLines[i]!);
      }
      return out;
    }
    const lineWidths = cachedCap.lineWidths;
    const out: string[] = [];
    for (let i = 0; i < len; i++) {
      const line = capLines[i]!;
      const lw = lineWidths[i]!;
      if (lw >= 0 && lw <= contentWidth) {
        const isFirst = out.length === 0;
        if (dim.fast) out.push(`${isFirst ? firstDimStart : contDimStart}${line}${dim.end}`);
        else out.push((isFirst ? firstPrefix : contPrefix) + theme.fg("dim", line));
      } else {
        const chunks = wrapSingleLineFast(line, contentWidth);
        for (let k = 0; k < chunks.length; k++) {
          const seg = chunks[k]!;
          const isFirst = out.length === 0;
          const segW = fastVisibleWidth(seg);
          const fitted = segW >= 0 && segW <= contentWidth ? seg : fitToWidth(seg, contentWidth, ELLIPSIS_OPTIONS);
          if (dim.fast) out.push(`${isFirst ? firstDimStart : contDimStart}${fitted}${dim.end}`);
          else out.push((isFirst ? firstPrefix : contPrefix) + theme.fg("dim", fitted));
        }
      }
    }
    return out;
  }

  // Full capture + wrap + style path (also records checkpoint for subsequent streaming chunks).
  const captured: string[] = [];
  let seenNonBlank = false;
  let pendingBlankLine: string | undefined;
  let shared = Infinity;

  const scanRange = (from: number, to: number): void => {
    for (let i = from; i < to; i++) {
      const line = source[i]!;
      const lineIndent = leadingWhitespaceLength(line);
      if (lineIndent < 0) {
        if (seenNonBlank && pendingBlankLine === undefined) pendingBlankLine = line;
        continue;
      }
      if (!seenNonBlank) {
        seenNonBlank = true;
      } else if (pendingBlankLine !== undefined) {
        captured.push(pendingBlankLine);
        pendingBlankLine = undefined;
      }
      if (lineIndent < shared) shared = lineIndent;
      captured.push(line);
    }
  };

  let cpFinalizedLen = 0;
  let cpCapturedCount = 0;
  let cpSeenNonBlank = false;
  let cpPendingBlank: string | undefined;
  let cpShared = Infinity;

  if (analysis.stripFooter) {
    scanRange(0, skipStart);
    scanRange(skipEnd, bodyEnd);
  } else if (meta !== undefined && meta.finalizedLen > 0 && meta.finalizedLen <= bodyEnd) {
    cpFinalizedLen = meta.finalizedLen;
    scanRange(0, cpFinalizedLen);
    cpCapturedCount = captured.length;
    cpSeenNonBlank = seenNonBlank;
    cpPendingBlank = pendingBlankLine;
    cpShared = shared;
    if (cpFinalizedLen < bodyEnd) scanRange(cpFinalizedLen, bodyEnd);
  } else {
    scanRange(0, bodyEnd);
  }

  if (captured.length === 0) {
    expandedStreamCache.delete(member);
    expandedCaptureCache.set(source, { bodyEnd, skipStart, skipEnd, captured, lineWidths: new Int32Array(0), maxFastWidth: 0 });
    return [firstPrefix + theme.fg("dim", fitToWidth(emptyLabel, contentWidth, ELLIPSIS_OPTIONS))];
  }

  const shouldDedent = shared > 0 && Number.isFinite(shared);
  const capLen = captured.length;
  const lineWidths = new Int32Array(capLen);
  let maxFastWidth = 0;
  const out: string[] = [];
  let cpStyledLen = 0;
  for (let i = 0; i < capLen; i++) {
    const line = shouldDedent ? captured[i]!.slice(shared) : captured[i]!;
    if (shouldDedent) captured[i] = line;
    const fastW = fastVisibleWidth(line);
    lineWidths[i] = fastW;
    if (fastW < 0) maxFastWidth = -1;
    else if (maxFastWidth >= 0 && fastW > maxFastWidth) maxFastWidth = fastW;
    if (fastW >= 0 && fastW <= contentWidth) {
      const isFirst = out.length === 0;
      if (dim.fast) out.push(`${isFirst ? firstDimStart : contDimStart}${line}${dim.end}`);
      else out.push((isFirst ? firstPrefix : contPrefix) + theme.fg("dim", line));
    } else {
      const chunks = wrapSingleLineFast(line, contentWidth);
      for (let k = 0; k < chunks.length; k++) {
        const seg = chunks[k]!;
        const isFirst = out.length === 0;
        const segW = fastVisibleWidth(seg);
        const fitted = segW >= 0 && segW <= contentWidth ? seg : fitToWidth(seg, contentWidth, ELLIPSIS_OPTIONS);
        if (dim.fast) out.push(`${isFirst ? firstDimStart : contDimStart}${fitted}${dim.end}`);
        else out.push((isFirst ? firstPrefix : contPrefix) + theme.fg("dim", fitted));
      }
    }
    if (cpFinalizedLen > 0 && i + 1 === cpCapturedCount) {
      cpStyledLen = out.length;
    }
  }

  expandedCaptureCache.set(source, { bodyEnd, skipStart, skipEnd, captured, lineWidths, maxFastWidth });

  if ((member.status === "running" || member.status === "pending") && meta !== undefined && cpFinalizedLen > 0 && cpStyledLen >= 1) {
    expandedStreamCache.set(member, {
      sourceId: meta.sourceId,
      finalizedLen: cpFinalizedLen,
      seenNonBlank: cpSeenNonBlank,
      pendingBlankLine: cpPendingBlank,
      shared: cpShared,
      appliedShared: shared,
      width,
      contentWidth,
      indent,
      themeToken,
      toolThemeKey,
      noColor,
      appearance,
      colorMode,
      cpStyledLen,
      styledRows: out,
    });
  } else {
    expandedStreamCache.delete(member);
  }
  return out;
}

function highlightShellLines(command: string, theme: Theme): string[] {
  const textFg = typeof theme.getFgAnsi === "function" ? theme.getFgAnsi("text") : "";
  const rawLines = command.split("\n");
  for (let i = 0; i < rawLines.length; i++) {
    if (rawLines[i]!.length > MAX_HIGHLIGHT_LINE_CHARS) {
      return textFg ? rawLines.map(line => paintForeground(line, textFg)) : rawLines;
    }
  }
  try {
    const highlighted = highlightCode(command, "bash");
    return textFg ? highlighted.map(line => paintForeground(line, textFg)) : highlighted;
  } catch {
    return textFg ? rawLines.map(line => paintForeground(line, textFg)) : rawLines;
  }
}

function commandSyntaxFingerprint(theme: Theme, themeToken: object | undefined): string {
  if (themeToken !== undefined) {
    return `${colorModeOf(theme)}\0${getEditSyntaxFingerprint(theme)}`;
  }
  return `${colorModeOf(theme)}\0${typeof theme.getFgAnsi === "function" ? theme.getFgAnsi("text") : ""}\0${getEditSyntaxFingerprint(theme)}`;
}

function commandLines(
  member: BashMember,
  analysis: MemberAnalysis,
  expanded: boolean,
  theme: Theme,
  width: number,
  toolThemeKey: string,
  themeToken: object | undefined,
): string[] {
  const diag = analysis.diagnostic;
  const isWarning = diag?.warning === true;
  const exitCode = diag?.exitCode;
  const isNonZero = !isWarning && member.status === "failed";

  // Match Codex CLI v0.172.0: compact non-zero uses bold default bullet + `Exited (status N)`,
  // running uses accent bullet + `Running`, success uses bold green bullet + `Ran`,
  // expanded failure uses bold red bullet + `Exited (status N)` / `Ran`.
  let headerMode: string;
  if (member.status === "running" || member.status === "pending") {
    headerMode = "running";
  } else if (isWarning) {
    headerMode = diag?.text === "Interrupted" ? "interrupted" : "timed_out";
  } else if (isNonZero && !expanded) {
    headerMode = exitCode ? `fc:${exitCode}` : "fc";
  } else if (isNonZero) {
    headerMode = exitCode ? `fe:${exitCode}` : "fe";
  } else {
    headerMode = "completed";
  }

  const cache = member.cache;
  const memberId = cache.identity(member);
  const syntaxFp = commandSyntaxFingerprint(theme, themeToken);

  let cmdSlots = commandRenderCache.get(member);
  const existing = expanded ? cmdSlots?.expanded : cmdSlots?.compact;
  if (
    existing !== undefined
    && existing.memberId === memberId
    && existing.commandRevision === member.commandRevision
    && existing.headerMode === headerMode
    && existing.width === width
    && existing.toolThemeKey === toolThemeKey
    && existing.syntaxFp === syntaxFp
  ) {
    return existing.lines;
  }

  const computeCommand = (): string[] => {
    let marker: string;
    let verb: string;
    if (member.status === "running" || member.status === "pending") {
      marker = codexToolMarker(theme, "running", "bash");
      verb = "Running";
    } else if (isWarning) {
      marker = codexToolMarker(theme, "interrupted", "bash");
      verb = diag?.text === "Interrupted" ? "Interrupted" : "Timed out";
    } else if (isNonZero && !expanded) {
      marker = theme.bold(theme.fg("text", "•"));
      verb = exitCode ? `Exited (status ${exitCode})` : "Failed";
    } else if (isNonZero) {
      marker = codexToolMarker(theme, "failed", "bash");
      verb = exitCode ? `Exited (status ${exitCode})` : "Failed";
    } else {
      marker = codexToolMarker(theme, "completed", "bash");
      verb = "Ran";
    }

    const prefix = `${marker} ${theme.bold(theme.fg("toolTitle", verb))} `;
    const continuation = width >= 8 ? theme.fg("dim", "  │ ") : "";
    const syntaxKey = `codex-bash-syntax\0${memberId}\0${member.commandRevision}\0${syntaxFp}`;
    const highlighted = cachedLines(member, "command", member.commandRevision, syntaxKey, () => {
      const cleaned = clean(member.command) || "…";
      return highlightShellLines(cleaned, theme);
    });

    const firstRaw = highlighted[0] ?? "";
    const hasMoreLines = highlighted.length > 1;

    if (!expanded) {
      const single = hasMoreLines ? `${firstRaw}${theme.fg("dim", " …")}` : firstRaw;
      return [fitToWidth(`${prefix}${single}`, width, ELLIPSIS_OPTIONS)];
    }

    // Static width of "• <verb> " is 2 + verb.length + 1.
    const prefixWidth = 3 + verb.length;
    if (!hasMoreLines && prefixWidth < width && measureVisibleWidth(firstRaw) <= width - prefixWidth) {
      return [`${prefix}${firstRaw}`];
    }

    const contRoom = Math.max(1, width - (width >= 8 ? 4 : 0));
    const wrapKey = `codex-bash-cmd-wrap\0${memberId}\0${member.commandRevision}\0${width}\0${prefixWidth}\0${syntaxFp}`;
    const wrappedSegments = cachedLines(member, "command", member.commandRevision, wrapKey, () => {
      const segments: string[] = [];
      if (prefixWidth < width) {
        const firstRoom = width - prefixWidth;
        const firstWrapped = wrapSingleLineFast(firstRaw, firstRoom);
        segments.push(firstWrapped[0] ?? "");
        if (firstWrapped.length > 1) {
          if (contRoom > firstRoom) {
            const overflow = wrapTextWithAnsiFast(firstWrapped.slice(1).join(""), contRoom);
            for (let k = 0; k < overflow.length; k++) segments.push(overflow[k]!);
          } else {
            for (let k = 1; k < firstWrapped.length; k++) segments.push(firstWrapped[k]!);
          }
        }
      } else {
        segments.push("");
        const wrapped = wrapSingleLineFast(firstRaw, contRoom);
        for (let k = 0; k < wrapped.length; k++) segments.push(wrapped[k]!);
      }
      for (let i = 1; i < highlighted.length; i++) {
        const wrapped = wrapSingleLineFast(highlighted[i]!, contRoom);
        for (let k = 0; k < wrapped.length; k++) segments.push(wrapped[k]!);
      }
      return segments;
    });

    const out = new Array<string>(wrappedSegments.length);
    for (let index = 0; index < wrappedSegments.length; index++) {
      const segment = wrappedSegments[index]!;
      if (index === 0) {
        out[index] = fitToWidth(prefixWidth < width ? `${prefix}${segment}` : prefix.trimEnd(), width, ELLIPSIS_OPTIONS);
      } else {
        out[index] = fitToWidth(`${continuation}${segment}`, width, ELLIPSIS_OPTIONS);
      }
    }
    return out;
  };

  const lines = computeCommand();
  if (!cmdSlots) {
    cmdSlots = {};
    commandRenderCache.set(member, cmdSlots);
  }
  const entry: CachedCmdRender = {
    memberId,
    commandRevision: member.commandRevision,
    headerMode,
    width,
    toolThemeKey,
    syntaxFp,
    lines,
  };
  if (expanded) cmdSlots.expanded = entry;
  else cmdSlots.compact = entry;
  return lines;
}

function renderCompactStyledRows(
  encoded: readonly string[],
  status: BashMember["status"],
  toggleKeys: string,
  theme: Theme,
  indent: string,
  contentWidth: number,
): string[] {
  const firstPrefix = indent ? theme.fg("dim", "  └ ") : "";
  const contPrefix = indent ? theme.fg("dim", indent) : "";
  const total = Number(encoded[0] ?? "0");
  if (total === 0) {
    const label = status === "running" || status === "pending" ? "Running…" : "(no output)";
    return [firstPrefix + theme.fg("dim", fitToWidth(label, contentWidth, ELLIPSIS_OPTIONS))];
  }
  const tailCount = encoded.length - 1;
  const hidden = total - tailCount;
  const out = new Array<string>(tailCount + (hidden > 0 ? 1 : 0));
  for (let i = 0; i < tailCount; i++) {
    out[i] = (i === 0 ? firstPrefix : contPrefix) + theme.fg("dim", fitToWidth(encoded[i + 1]!, contentWidth, ELLIPSIS_OPTIONS));
  }
  if (hidden > 0) {
    const notice = `… +${hidden} earlier ${hidden === 1 ? "line" : "lines"}${toggleKeys ? ` (${toggleKeys} to expand)` : ""}`;
    out[tailCount] = contPrefix + theme.fg("dim", fitToWidth(notice, contentWidth, ELLIPSIS_OPTIONS));
  }
  return out;
}

function matchesSteadyBash(
  steady: SteadyBashCache,
  group: BashGroup,
  width: number,
  expanded: boolean,
  toggleKeys: string,
  themeToken: object,
  appearance: unknown,
  colorMode: "truecolor" | "256color",
  noColor: boolean,
  grammarEpoch: "eager" | "full",
): boolean {
  const members = group.members;
  if (
    steady.width !== width
    || steady.expanded !== expanded
    || steady.toggleKeys !== toggleKeys
    || steady.themeToken !== themeToken
    || steady.appearance !== appearance
    || steady.colorMode !== colorMode
    || steady.noColor !== noColor
    || steady.grammarEpoch !== grammarEpoch
    || steady.memberCount !== members.length
  ) {
    return false;
  }
  if (members.length === 1) {
    const m = members[0]!;
    return (
      m.cache.active
      && steady.m0 === m
      && steady.m0Scope === m.cache
      && steady.m0Status === m.status
      && steady.m0CmdRev === m.commandRevision
      && steady.m0OutRev === m.outputRevision
      && steady.m0Command === m.command
      && steady.m0Details === m.details
      && steady.m0FullPath === m.details?.fullOutputPath
      && steady.m0FullError === m.details?.fullOutputError
      && steady.m0Truncated === Boolean(m.details?.truncation?.truncated)
    );
  }
  const sMembers = steady.members!;
  const sScopes = steady.scopes!;
  const sStatuses = steady.statuses!;
  const sCmdRevs = steady.cmdRevs!;
  const sOutRevs = steady.outRevs!;
  const sCommands = steady.commands!;
  const sDetails = steady.details!;
  const sFullPaths = steady.fullPaths!;
  const sFullErrors = steady.fullErrors!;
  const sTrunc = steady.truncated!;
  for (let i = 0; i < members.length; i++) {
    const m = members[i]!;
    if (
      !m.cache.active
      || sMembers[i] !== m
      || sScopes[i] !== m.cache
      || sStatuses[i] !== m.status
      || sCmdRevs[i] !== m.commandRevision
      || sOutRevs[i] !== m.outputRevision
      || sCommands[i] !== m.command
      || sDetails[i] !== m.details
      || sFullPaths[i] !== m.details?.fullOutputPath
      || sFullErrors[i] !== m.details?.fullOutputError
      || sTrunc[i] !== Boolean(m.details?.truncation?.truncated)
    ) {
      return false;
    }
  }
  return true;
}

function saveSteadyBash(
  group: BashGroup,
  width: number,
  expanded: boolean,
  toggleKeys: string,
  themeToken: object,
  appearance: unknown,
  colorMode: "truecolor" | "256color",
  noColor: boolean,
  grammarEpoch: "eager" | "full",
  lines: string[],
): void {
  const members = group.members;
  for (let i = 0; i < members.length; i++) {
    if (!members[i]!.cache.active) return;
  }
  if (members.length === 1) {
    const m = members[0]!;
    steadyBashCache.set(group, {
      width,
      expanded,
      toggleKeys,
      themeToken,
      appearance,
      colorMode,
      noColor,
      grammarEpoch,
      memberCount: 1,
      m0: m,
      m0Scope: m.cache,
      m0Status: m.status,
      m0CmdRev: m.commandRevision,
      m0OutRev: m.outputRevision,
      m0Command: m.command,
      m0Details: m.details,
      m0FullPath: m.details?.fullOutputPath,
      m0FullError: m.details?.fullOutputError,
      m0Truncated: Boolean(m.details?.truncation?.truncated),
      lines,
    });
    return;
  }
  const len = members.length;
  const sMembers = new Array<BashMember>(len);
  const sScopes = new Array<RenderCacheScope>(len);
  const sStatuses = new Array<BashMember["status"]>(len);
  const sCmdRevs = new Array<number>(len);
  const sOutRevs = new Array<number>(len);
  const sCommands = new Array<string>(len);
  const sDetails = new Array<BashMember["details"]>(len);
  const sFullPaths = new Array<unknown>(len);
  const sFullErrors = new Array<unknown>(len);
  const sTrunc = new Array<boolean>(len);
  for (let i = 0; i < len; i++) {
    const m = members[i]!;
    sMembers[i] = m;
    sScopes[i] = m.cache;
    sStatuses[i] = m.status;
    sCmdRevs[i] = m.commandRevision;
    sOutRevs[i] = m.outputRevision;
    sCommands[i] = m.command;
    sDetails[i] = m.details;
    sFullPaths[i] = m.details?.fullOutputPath;
    sFullErrors[i] = m.details?.fullOutputError;
    sTrunc[i] = Boolean(m.details?.truncation?.truncated);
  }
  steadyBashCache.set(group, {
    width,
    expanded,
    toggleKeys,
    themeToken,
    appearance,
    colorMode,
    noColor,
    grammarEpoch,
    memberCount: len,
    m0CmdRev: 0,
    m0OutRev: 0,
    m0Truncated: false,
    members: sMembers,
    scopes: sScopes,
    statuses: sStatuses,
    cmdRevs: sCmdRevs,
    outRevs: sOutRevs,
    commands: sCommands,
    details: sDetails,
    fullPaths: sFullPaths,
    fullErrors: sFullErrors,
    truncated: sTrunc,
    lines,
  });
}

function isExpandedBodyEmpty(source: readonly string[], analysis: MemberAnalysis): boolean {
  if (analysis.emptySentinel) return true;
  const bodyEnd = analysis.bodyEnd;
  const skipStart = analysis.stripFooter ? analysis.stripFooter.start : bodyEnd;
  const skipEnd = analysis.stripFooter ? analysis.stripFooter.end : bodyEnd;
  for (let i = 0; i < skipStart; i++) {
    if (leadingWhitespaceLength(source[i]!) >= 0) return false;
  }
  for (let i = skipEnd; i < bodyEnd; i++) {
    if (leadingWhitespaceLength(source[i]!) >= 0) return false;
  }
  return true;
}

export function renderBashGroup(group: BashGroup, expanded: boolean, theme: Theme, availableWidth: number, toggleKeys: string): string[] {
  const width = normalizeWidth(availableWidth);
  if (!width) return [];

  const themeToken = getThemeMemoToken(theme);
  const noColor = isNoColor();
  const colorMode = colorModeOf(theme);
  const appearance = theme.appearance;
  const grammarEpoch = themeToken !== undefined ? getHighlightGrammarEpoch(theme) : "eager";

  if (themeToken !== undefined && group.members.length > 0) {
    const steady = steadyBashCache.get(group);
    if (
      steady !== undefined
      && matchesSteadyBash(steady, group, width, expanded, toggleKeys, themeToken, appearance, colorMode, noColor, grammarEpoch)
    ) {
      return steady.lines;
    }
  }

  const toolThemeKey = getToolThemeFingerprint(theme);
  const indent = width >= 6 ? "    " : "";
  const contentWidth = Math.max(1, width - indent.length);

  const lines: string[] = [];
  for (let m = 0; m < group.members.length; m++) {
    const member = group.members[m]!;
    if (member.status === "pending") continue;
    if (!member.cache.active) releaseStreamingCaches(member);
    if (lines.length) lines.push("");
    const analysis = analyze(member);
    const cmdOut = commandLines(member, analysis, expanded, theme, width, toolThemeKey, themeToken);
    for (let i = 0; i < cmdOut.length; i++) lines.push(cmdOut[i]!);

    const cache = member.cache;
    const memberId = cache.identity(member);
    const captureKey = analysis.emptySentinel
      ? "empty"
      : `${analysis.bodyEnd}:${analysis.stripFooter ? `${analysis.stripFooter.start}-${analysis.stripFooter.end}` : "none"}`;

    if (!expanded) {
      const compactKey = `codex-bash-compact\0${memberId}\0${member.outputRevision}\0${captureKey}`;
      const encoded = cachedLines(member, "output", member.outputRevision, compactKey, () => captureCompactEncoded(member, analysis));
      const isEmpty = encoded[0] === "0";
      const styledKey = `${compactKey}\0styled\0${width}\0${toggleKeys}\0${toolThemeKey}\0${isEmpty ? member.status : ""}`;
      const styled = cachedLines(member, "output", member.outputRevision, styledKey, () =>
        renderCompactStyledRows(encoded, member.status, toggleKeys, theme, indent, contentWidth));
      for (let i = 0; i < styled.length; i++) lines.push(styled[i]!);
    } else {
      const emptyStatusTag = isExpandedBodyEmpty(physical(member), analysis)
        ? (member.status === "running" ? "r" : "s")
        : "";
      const styledKey = `codex-bash-out-styled\0${memberId}\0${member.outputRevision}\0${captureKey}\0${width}\0${toolThemeKey}\0${emptyStatusTag}`;
      const styled = cachedLines(member, "output", member.outputRevision, styledKey, () =>
        renderExpandedOutput(
          member,
          analysis,
          theme,
          width,
          indent,
          contentWidth,
          toolThemeKey,
          themeToken,
          noColor,
          appearance,
          colorMode,
        ));
      for (let i = 0; i < styled.length; i++) lines.push(styled[i]!);
    }

    if (analysis.warning) {
      const warnWrapped = wrapTextWithAnsiFast(analysis.warning, contentWidth);
      for (let i = 0; i < warnWrapped.length; i++) {
        lines.push(fitToWidth(indent + theme.fg("warning", warnWrapped[i]!), width, ELLIPSIS_OPTIONS));
      }
    }
    if (member.status !== "running" || !member.cache.active) {
      releaseStreamingCaches(member);
    }
  }

  if (themeToken !== undefined && group.members.length > 0) {
    saveSteadyBash(group, width, expanded, toggleKeys, themeToken, appearance, colorMode, noColor, grammarEpoch, lines);
  }
  return lines;
}
