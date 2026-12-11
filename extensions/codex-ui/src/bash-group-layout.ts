import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { BashGroup, BashMember } from "../../../shared/ui/bash-groups.js";
import { sanitizeDiffSource } from "../../../shared/ui/diff-source.js";
import { cleanTerminalText as clean } from "../../../shared/ui/explore-output.js";
import {
  fastVisibleWidth,
  fitToWidth,
  normalizeWidth,
  paintForeground,
  wrapSingleLineFast,
  wrapTextWithAnsiFast,
} from "../../../shared/ui/layout.js";
import { getEditSyntaxFingerprint } from "../../../shared/ui/syntax-palette.js";
import { canMemoizeTheme, getToolThemeFingerprint } from "../../../shared/ui/theme-fingerprint.js";
import { codexToolMarker, colorModeOf } from "./codex-palette.js";

const COMPACT_TAIL_LINES = 3;
const MAX_HIGHLIGHT_LINE_CHARS = 4096;
const MAX_WARNING_ERROR_CODEPOINTS = 256;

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
  rawPrefixLines: string[];
  cleanPrefixLines: string[];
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

interface ExpandedLineCache {
  contentWidth: number;
  wrapped: Map<string, readonly string[]>;
  styledThemeKey: string;
  styledIndent: string;
  styledCont: Map<string, string>;
}

const MAX_EXPANDED_LINE_CACHE = 2048;

const rawTails = new WeakMap<readonly string[], RawTail>();
const incrementalPhysical = new WeakMap<BashMember, PhysicalIncrementalState>();
const analysisCache = new WeakMap<BashMember, CachedAnalysisEntry>();
const commandRenderCache = new WeakMap<BashMember, { compact?: CachedCmdRender; expanded?: CachedCmdRender }>();
const expandedLineCache = new WeakMap<BashMember, ExpandedLineCache>();

const EXIT_CODE_RE = /^Command exited with code (-?[1-9]\d*)$/u;
const TIMEOUT_RE = /^Command timed out after \d+(?:\.\d+)? seconds$/u;
const EXTENDED_TIMEOUT_RE = /^Command timed out after \d+(?:\.\d+)? seconds\. The shell exited with code -?\d+ after \d+(?:\.\d+)? seconds, but background processes it started kept writing output until the timeout\.$/u;
const FOOTER_RE = /^\[Showing (?:lines \d+-\d+ of \d+(?: \([^\n()]+ limit\))?|last [^\n()]+ of line \d+ \(line is [^\n()]+\))\. (Full output: |Could not save the full output: )([\s\S]*)\]$/u;

function measureWidth(text: string): number {
  const fast = fastVisibleWidth(text);
  return fast >= 0 ? fast : visibleWidth(text);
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

function extractRawTail(rawLines: readonly string[], cleanLines: readonly string[]): RawTail {
  if (!cleanLines.length) return {};
  const diagnostic = parseDiagnostic(cleanLines);
  const rawDiag = parseDiagnostic(rawLines);
  const resolveFooter = (cleanLimit: number, rawLimit: number): ParsedFooter | undefined => {
    const cleanFooter = parseFooter(cleanLines, cleanLimit);
    const rawFooter = parseFooter(rawLines, rawLimit);
    if (!cleanFooter || !rawFooter || rawFooter.kind !== cleanFooter.kind) return undefined;
    return {
      kind: cleanFooter.kind,
      rawValue: rawFooter.rawValue,
      start: cleanFooter.start,
      end: cleanFooter.end,
      singleLine: cleanFooter.singleLine && rawFooter.singleLine,
    };
  };
  const footerAtEnd = resolveFooter(cleanLines.length, rawLines.length);
  const footerBeforeDiag = diagnostic
    ? resolveFooter(diagnostic.bodyEnd, rawDiag ? rawDiag.bodyEnd : rawLines.length)
    : undefined;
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
        const suffixRawLines = suffix.split("\n");
        const suffixCleanLines = cleanSuffix.split("\n");
        const rawLines = prev.rawPrefixLines.concat(suffixRawLines);
        const lines = prev.cleanPrefixLines.concat(suffixCleanLines);

        const lastNlInSuffix = suffix.lastIndexOf("\n");
        if (lastNlInSuffix >= 0 && !hasUnclosedEscapeInRange(suffix, 0, lastNlInSuffix + 1)) {
          incrementalPhysical.set(member, {
            rawPrefix: firstText.slice(0, prev.rawPrefix.length + lastNlInSuffix + 1),
            rawPrefixLines: rawLines.slice(0, rawLines.length - 1),
            cleanPrefixLines: lines.slice(0, lines.length - 1),
          });
        }
        rawTails.set(lines, extractRawTail(rawLines, lines));
        return lines;
      }

      const cleanText = clean(firstText);
      const lines = cleanText ? cleanText.split("\n") : [];
      const rawLines = firstText.split("\n");
      const lastNl = firstText.lastIndexOf("\n");
      if (lastNl >= 0 && lines.length > 0 && !hasUnclosedEscapeInRange(firstText, 0, lastNl + 1)) {
        incrementalPhysical.set(member, {
          rawPrefix: firstText.slice(0, lastNl + 1),
          rawPrefixLines: rawLines.slice(0, rawLines.length - 1),
          cleanPrefixLines: lines.slice(0, lines.length - 1),
        });
      } else {
        incrementalPhysical.delete(member);
      }
      rawTails.set(lines, extractRawTail(rawLines, lines));
      return lines;
    }

    incrementalPhysical.delete(member);
    const rawText = multiBlocks.join("\n");
    const cleanBlocks = new Array<string>(multiBlocks.length);
    for (let i = 0; i < multiBlocks.length; i++) cleanBlocks[i] = clean(multiBlocks[i]!);
    const cleanText = cleanBlocks.join("\n");
    const lines = cleanText ? cleanText.split("\n") : [];
    const rawLines = rawText ? rawText.split("\n") : [];
    rawTails.set(lines, extractRawTail(rawLines, lines));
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
 * Single-pass compact capture equivalent to `dedent(collapseBlankRuns(trimBlankEdges(sliced)))`
 * keeping only total line count and the dedented last `COMPACT_TAIL_LINES` lines.
 * Returns `[String(totalCount), ...tailLines]` for direct storage in `ToolRenderCache`.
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
  } else {
    scanRange(0, bodyEnd);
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

/** Single-pass full capture for expanded mode without intermediate sliced/trimmed arrays. */
function captureExpanded(member: BashMember, analysis: MemberAnalysis): string[] {
  if (analysis.emptySentinel) return [];
  const source = physical(member);
  const bodyEnd = analysis.bodyEnd;
  const skipStart = analysis.stripFooter ? analysis.stripFooter.start : bodyEnd;
  const skipEnd = analysis.stripFooter ? analysis.stripFooter.end : bodyEnd;

  const out: string[] = [];
  let seenNonBlank = false;
  let pendingBlankLine: string | undefined;
  let shared = Infinity;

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
        out.push(pendingBlankLine);
        pendingBlankLine = undefined;
      }
      if (indent < shared) shared = indent;
      out.push(line);
    }
  };

  if (analysis.stripFooter) {
    scanRange(0, skipStart);
    scanRange(skipEnd, bodyEnd);
  } else {
    scanRange(0, bodyEnd);
  }

  if (shared > 0 && Number.isFinite(shared)) {
    for (let i = 0; i < out.length; i++) {
      out[i] = out[i]!.slice(shared);
    }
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

function commandSyntaxFingerprint(theme: Theme): string {
  if (canMemoizeTheme(theme)) {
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
  const syntaxFp = commandSyntaxFingerprint(theme);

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
      return [fitToWidth(`${prefix}${single}`, width, { ellipsis: "…" })];
    }

    // Static width of "• <verb> " is 2 + verb.length + 1.
    const prefixWidth = 3 + verb.length;
    if (!hasMoreLines && prefixWidth < width && measureWidth(firstRaw) <= width - prefixWidth) {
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
        out[index] = fitToWidth(prefixWidth < width ? `${prefix}${segment}` : prefix.trimEnd(), width, { ellipsis: "…" });
      } else {
        out[index] = fitToWidth(`${continuation}${segment}`, width, { ellipsis: "…" });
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
    return [firstPrefix + theme.fg("dim", fitToWidth(label, contentWidth, { ellipsis: "…" }))];
  }
  const tailCount = encoded.length - 1;
  const hidden = total - tailCount;
  const out = new Array<string>(tailCount + (hidden > 0 ? 1 : 0));
  for (let i = 0; i < tailCount; i++) {
    out[i] = (i === 0 ? firstPrefix : contPrefix) + theme.fg("dim", fitToWidth(encoded[i + 1]!, contentWidth, { ellipsis: "…" }));
  }
  if (hidden > 0) {
    const notice = `… +${hidden} earlier ${hidden === 1 ? "line" : "lines"}${toggleKeys ? ` (${toggleKeys} to expand)` : ""}`;
    out[tailCount] = contPrefix + theme.fg("dim", fitToWidth(notice, contentWidth, { ellipsis: "…" }));
  }
  return out;
}

function getExpandedLineCache(
  member: BashMember,
  contentWidth: number,
  toolThemeKey: string,
  indent: string,
): ExpandedLineCache {
  let entry = expandedLineCache.get(member);
  if (entry === undefined) {
    entry = {
      contentWidth,
      wrapped: new Map(),
      styledThemeKey: toolThemeKey,
      styledIndent: indent,
      styledCont: new Map(),
    };
    expandedLineCache.set(member, entry);
    return entry;
  }
  if (entry.contentWidth !== contentWidth) {
    entry.contentWidth = contentWidth;
    entry.wrapped.clear();
    entry.styledCont.clear();
    entry.styledThemeKey = toolThemeKey;
    entry.styledIndent = indent;
  } else {
    if (entry.wrapped.size >= MAX_EXPANDED_LINE_CACHE) entry.wrapped.clear();
    if (entry.styledThemeKey !== toolThemeKey || entry.styledIndent !== indent || entry.styledCont.size >= MAX_EXPANDED_LINE_CACHE) {
      entry.styledThemeKey = toolThemeKey;
      entry.styledIndent = indent;
      entry.styledCont.clear();
    }
  }
  return entry;
}

function renderExpandedStyledRows(
  member: BashMember,
  visual: readonly string[],
  status: BashMember["status"],
  theme: Theme,
  indent: string,
  contentWidth: number,
  toolThemeKey: string,
): string[] {
  const firstPrefix = indent ? theme.fg("dim", "  └ ") : "";
  const contPrefix = indent ? theme.fg("dim", indent) : "";
  if (visual.length === 0) {
    const label = status === "running" || status === "pending" ? "Running…" : "(no output)";
    return [firstPrefix + theme.fg("dim", fitToWidth(label, contentWidth, { ellipsis: "…" }))];
  }
  const out = new Array<string>(visual.length);
  out[0] = firstPrefix + theme.fg("dim", fitToWidth(visual[0]!, contentWidth, { ellipsis: "…" }));
  if (visual.length === 1) return out;

  if (canMemoizeTheme(theme)) {
    const styledCache = getExpandedLineCache(member, contentWidth, toolThemeKey, indent).styledCont;
    for (let i = 1; i < visual.length; i++) {
      const seg = visual[i]!;
      let painted = styledCache.get(seg);
      if (painted === undefined) {
        painted = contPrefix + theme.fg("dim", fitToWidth(seg, contentWidth, { ellipsis: "…" }));
        styledCache.set(seg, painted);
      }
      out[i] = painted;
    }
    return out;
  }

  for (let i = 1; i < visual.length; i++) {
    out[i] = contPrefix + theme.fg("dim", fitToWidth(visual[i]!, contentWidth, { ellipsis: "…" }));
  }
  return out;
}

export function renderBashGroup(group: BashGroup, expanded: boolean, theme: Theme, availableWidth: number, toggleKeys: string): string[] {
  const width = normalizeWidth(availableWidth);
  if (!width) return [];
  const toolThemeKey = getToolThemeFingerprint(theme);
  const indent = width >= 6 ? "    " : "";
  const contentWidth = Math.max(1, width - indent.length);

  const lines: string[] = [];
  for (let m = 0; m < group.members.length; m++) {
    const member = group.members[m]!;
    if (member.status === "pending") continue;
    if (lines.length) lines.push("");
    const analysis = analyze(member);
    const cmdOut = commandLines(member, analysis, expanded, theme, width, toolThemeKey);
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
      const key = `codex-bash-out\0${memberId}\0${member.outputRevision}\0${captureKey}\0${contentWidth}\0true`;
      const visual = cachedLines(member, "output", member.outputRevision, key, () => {
        const captured = captureExpanded(member, analysis);
        const wrapCache = getExpandedLineCache(member, contentWidth, toolThemeKey, indent).wrapped;
        const wrappedOut: string[] = [];
        for (let i = 0; i < captured.length; i++) {
          const line = captured[i]!;
          let chunks = wrapCache.get(line);
          if (chunks === undefined) {
            chunks = wrapSingleLineFast(line, contentWidth);
            wrapCache.set(line, chunks);
          }
          if (chunks.length === 1) {
            wrappedOut.push(chunks[0]!);
          } else {
            for (let k = 0; k < chunks.length; k++) wrappedOut.push(chunks[k]!);
          }
        }
        return wrappedOut;
      });
      const styledKey = `${key}\0styled\0true\0${width}\0${toggleKeys}\0${toolThemeKey}\0${visual.length ? "" : member.status}`;
      const styled = cachedLines(member, "output", member.outputRevision, styledKey, () =>
        renderExpandedStyledRows(member, visual, member.status, theme, indent, contentWidth, toolThemeKey));
      for (let i = 0; i < styled.length; i++) lines.push(styled[i]!);
    }

    if (analysis.warning) {
      const warnWrapped = wrapTextWithAnsiFast(analysis.warning, contentWidth);
      for (let i = 0; i < warnWrapped.length; i++) {
        lines.push(fitToWidth(indent + theme.fg("warning", warnWrapped[i]!), width, { ellipsis: "…" }));
      }
    }
  }
  return lines;
}
