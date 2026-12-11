import {
  fastVisibleWidth,
  hostAnsiCodeLength,
  stripTerminalSequencesFast,
  wrapTextWithAnsiFast,
} from "./layout.js";
import type { ToolStatus } from "./tool-status.js";

export type ExploreToolKind = "grep" | "find" | "ls";

export interface ParsedExploreOutput {
  emptySentinel?: string;
  bodyLines: string[];
  notices: string[];
  itemCount: number;
  hasGrepContext: boolean;
}

export interface ExploreCallStatusInput {
  isPartial: boolean;
  isError: boolean;
  executionStarted: boolean;
}

export interface CleanTerminalCache {
  readonly rawPrefix: string;
  readonly cleanedPrefix: string;
}

const EXPLORE_EMPTY_SENTINEL: Record<ExploreToolKind, string> = {
  grep: "No matches found",
  find: "No files found matching pattern",
  ls: "(empty directory)",
};

function isStrippedControlOrBidi(code: number): boolean {
  if (code < 0x20) return code !== 0x09 && code !== 0x0a;
  if (code >= 0x7f && code <= 0x9f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2066 && code <= 0x2069) return true;
  if (code >= 0xfff9 && code <= 0xfffb) return true;
  return false;
}

function cleanStrippedText(source: string, startAt = 0): string {
  const sLen = source.length;
  let chunks: string[] | undefined;
  let copyFrom = 0;
  let j = startAt;

  while (j < sLen) {
    const c = source.charCodeAt(j);
    if ((c >= 0x20 && c <= 0x7e) || c === 0x0a) {
      j++;
      continue;
    }
    if (c === 0x09) {
      if (!chunks) chunks = [];
      if (j > copyFrom) chunks.push(source.slice(copyFrom, j));
      chunks.push("  ");
      j++;
      copyFrom = j;
      continue;
    }
    // Preserve valid surrogate pairs (supplementary Unicode like emoji); strip lone surrogates.
    if (c >= 0xd800 && c <= 0xdbff) {
      if (j + 1 < sLen) {
        const low = source.charCodeAt(j + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          j += 2;
          continue;
        }
      }
      if (!chunks) chunks = [];
      if (j > copyFrom) chunks.push(source.slice(copyFrom, j));
      j++;
      copyFrom = j;
      continue;
    }
    if ((c >= 0xdc00 && c <= 0xdfff) || isStrippedControlOrBidi(c)) {
      if (!chunks) chunks = [];
      if (j > copyFrom) chunks.push(source.slice(copyFrom, j));
      j++;
      copyFrom = j;
      continue;
    }
    j++;
  }

  if (!chunks) return source;
  if (copyFrom < sLen) chunks.push(source.slice(copyFrom));
  return chunks.length === 1 ? chunks[0]! : chunks.join("");
}

let lastCleanUnclosedBeforeEnd = false;

function cleanTerminalTextInternal(text: string, prefixEnd: number): string {
  const len = text.length;
  let i = 0;
  while (i < len) {
    const c = text.charCodeAt(i);
    if ((c >= 0x20 && c <= 0x7e) || c === 0x0a) {
      i++;
    } else {
      break;
    }
  }
  if (i === len) {
    lastCleanUnclosedBeforeEnd = false;
    return text;
  }

  let out = "";
  let dirty = false;
  let copyFrom = 0;
  let unclosedBeforeEnd = false;

  while (i < len) {
    const c = text.charCodeAt(i);
    if ((c >= 0x20 && c <= 0x7e) || c === 0x0a) {
      i++;
      while (i < len) {
        const ch = text.charCodeAt(i);
        if ((ch >= 0x20 && ch <= 0x7e) || ch === 0x0a) i++;
        else break;
      }
      continue;
    }
    if (c === 0x1b) {
      const escStart = i;
      dirty = true;
      if (i > copyFrom) out += text.slice(copyFrom, i);
      if (i + 1 < len) {
        const next = text.charCodeAt(i + 1);
        if (next === 0x5b) {
          let j = i + 2;
          let matched = false;
          while (j < len) {
            const b = text.charCodeAt(j);
            if (b === 0x6d || b === 0x47 || b === 0x4b || b === 0x48 || b === 0x4a) {
              i = j + 1;
              matched = true;
              break;
            }
            j++;
          }
          if (!matched) {
            if (escStart < prefixEnd) unclosedBeforeEnd = true;
            i++;
          } else if (escStart < prefixEnd && i > prefixEnd) {
            unclosedBeforeEnd = true;
          }
        } else if (next === 0x5d || next === 0x5f) {
          const seqLen = hostAnsiCodeLength(text, i);
          if (seqLen > 0) {
            i += seqLen;
            if (escStart < prefixEnd && i > prefixEnd) unclosedBeforeEnd = true;
          } else {
            if (escStart < prefixEnd) unclosedBeforeEnd = true;
            i++;
          }
        } else {
          if (escStart + 1 >= prefixEnd && escStart < prefixEnd) unclosedBeforeEnd = true;
          i++;
        }
      } else {
        if (escStart < prefixEnd) unclosedBeforeEnd = true;
        i++;
      }
      copyFrom = i;
      continue;
    }
    if (c === 0x09) {
      dirty = true;
      out += i > copyFrom ? text.slice(copyFrom, i) + "  " : "  ";
      i++;
      copyFrom = i;
      continue;
    }
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 < len) {
        const low = text.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          i += 2;
          continue;
        }
        // An escape sequence between a high surrogate and a low surrogate can join them after stripping.
        if (low === 0x1b) {
          lastCleanUnclosedBeforeEnd = prefixEnd > 0 ? hasUnclosedEscapeInRange(text, 0, prefixEnd) : false;
          return cleanStrippedText(stripTerminalSequencesFast(text), 0);
        }
      }
      dirty = true;
      if (i > copyFrom) out += text.slice(copyFrom, i);
      i++;
      copyFrom = i;
      continue;
    }
    if ((c >= 0xdc00 && c <= 0xdfff) || isStrippedControlOrBidi(c)) {
      dirty = true;
      if (i > copyFrom) out += text.slice(copyFrom, i);
      i++;
      copyFrom = i;
      continue;
    }
    i++;
  }

  lastCleanUnclosedBeforeEnd = unclosedBeforeEnd;
  if (!dirty) return text;
  return copyFrom < len ? out + text.slice(copyFrom) : out;
}

/**
 * Strip ANSI/terminal sequences and unsafe control/bidi/lone-surrogate code points
 * while expanding tabs to 2 spaces. Single-pass zero-alloc on clean ASCII lines and
 * fused single-pass chunk-slicing on ANSI-styled lines.
 */
export function cleanTerminalText(text: string): string {
  return cleanTerminalTextInternal(text, 0);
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
 * Incrementally clean growing streaming output when `text` extends a previously
 * cleaned prefix ending on a newline with no unclosed escape sequences.
 */
export function cleanTerminalTextIncremental(
  text: string,
  cache?: CleanTerminalCache,
): { cleaned: string; cache: CleanTerminalCache } {
  if (cache && cache.rawPrefix.length > 0) {
    if (text === cache.rawPrefix) {
      return { cleaned: cache.cleanedPrefix, cache };
    }
    if (text.length >= cache.rawPrefix.length && text.startsWith(cache.rawPrefix)) {
      if (text.length === cache.rawPrefix.length) {
        return { cleaned: cache.cleanedPrefix, cache };
      }
      const suffix = text.slice(cache.rawPrefix.length);
      const lastSuffixNl = suffix.lastIndexOf("\n");
      const suffixPrefixEnd = lastSuffixNl >= 0 ? lastSuffixNl + 1 : 0;
      const cleanedSuffix = cleanTerminalTextInternal(suffix, suffixPrefixEnd);
      const unclosedBeforeEnd = lastCleanUnclosedBeforeEnd;
      const cleaned = cache.cleanedPrefix + cleanedSuffix;
      if (lastSuffixNl >= 0 && !unclosedBeforeEnd) {
        // Scan only `cleanedSuffix` for the last newline to avoid flattening the growing ConsString `cleaned`.
        const suffixSplitClean = cleanedSuffix.lastIndexOf("\n");
        const lastNl = cache.rawPrefix.length + lastSuffixNl;
        const cleanedPrefix = suffixSplitClean >= 0
          ? (suffixSplitClean === cleanedSuffix.length - 1
            ? cleaned
            : cache.cleanedPrefix + cleanedSuffix.slice(0, suffixSplitClean + 1))
          : cache.cleanedPrefix;
        return {
          cleaned,
          cache: {
            rawPrefix: text.slice(0, lastNl + 1),
            cleanedPrefix,
          },
        };
      }
      return { cleaned, cache };
    }
  }

  const lastNl = text.lastIndexOf("\n");
  const prefixEnd = lastNl >= 0 ? lastNl + 1 : 0;
  const cleaned = cleanTerminalTextInternal(text, prefixEnd);
  if (lastNl >= 0 && !lastCleanUnclosedBeforeEnd) {
    const splitClean = cleaned.lastIndexOf("\n");
    if (splitClean >= 0) {
      return {
        cleaned,
        cache: {
          rawPrefix: text.slice(0, lastNl + 1),
          cleanedPrefix: cleaned.slice(0, splitClean + 1),
        },
      };
    }
  }
  return { cleaned, cache: { rawPrefix: "", cleanedPrefix: "" } };
}

/** Sanitize a single-line inline display string. */
export function cleanInlineText(text: string): string {
  const len = text.length;
  if (len === 0) return "";
  // Fast path: printable ASCII without leading/trailing spaces or line breaks.
  if (text.charCodeAt(0) > 0x20 && text.charCodeAt(len - 1) > 0x20) {
    let i = 0;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c >= 0x20 && c <= 0x7e) i++;
      else break;
    }
    if (i === len) return text;
  }
  const cleaned = cleanTerminalText(text);
  const collapsed = cleaned.includes("\n") || cleaned.includes("\r")
    ? cleaned.replace(/[\r\n]+/gu, " ")
    : cleaned;
  return collapsed.trim();
}

/** Concatenate all text blocks from a Pi tool result content array. */
export function extractResultText(content: readonly { type: string; text?: string }[] | undefined): string {
  if (!content || content.length === 0) return "";
  let first: string | undefined;
  let parts: string[] | undefined;
  for (let i = 0; i < content.length; i++) {
    const block = content[i]!;
    if (block.type !== "text" || typeof block.text !== "string") continue;
    if (first === undefined) {
      first = block.text;
    } else {
      if (!parts) parts = [first];
      parts.push(block.text);
    }
  }
  if (parts) return parts.join("\n");
  return first ?? "";
}

/** Return true when Pi tool details report any truncation or limit metadata. */
export function hasTruncationMetadata(details: unknown): boolean {
  if (!details || typeof details !== "object") return false;
  const d = details as {
    matchLimitReached?: number;
    resultLimitReached?: number;
    entryLimitReached?: number;
    linesTruncated?: boolean;
    truncation?: { truncated?: boolean };
  };
  return Boolean(
    d.truncation?.truncated
    || d.matchLimitReached !== undefined
    || d.resultLimitReached !== undefined
    || d.entryLimitReached !== undefined
    || d.linesTruncated,
  );
}

/**
 * Parse Pi grep/find/ls output without regex heuristics on filenames or context lines.
 * Preserves blank lines and leading indentation in `bodyLines`, and recognizes empty sentinels
 * even when `details` is an empty `{}` object.
 */
export function parseExploreOutput(
  kind: ExploreToolKind,
  raw: string,
  details: unknown,
  args: Record<string, unknown>,
): ParsedExploreOutput {
  const normalized = raw.includes("\r\n") ? raw.replace(/\r\n/gu, "\n") : raw;
  const trimmed = normalized.trim();
  if (!trimmed) {
    return { bodyLines: [], notices: [], itemCount: 0, hasGrepContext: false };
  }
  const hasTruncation = hasTruncationMetadata(details);
  if (!hasTruncation && trimmed === EXPLORE_EMPTY_SENTINEL[kind]) {
    return { emptySentinel: trimmed, bodyLines: [], notices: [], itemCount: 0, hasGrepContext: false };
  }

  let bodyLines = normalized.split("\n");
  let notices: string[] = [];
  if (hasTruncation) {
    const trimmedLines = normalized.trimEnd().split("\n");
    const sepIndex = trimmedLines.lastIndexOf("");
    if (sepIndex > 0) {
      const tail = trimmedLines.slice(sepIndex + 1).map(cleanInlineText).filter(Boolean);
      if (tail.length > 0 && tail.every((line) => line.startsWith("[") && line.endsWith("]"))) {
        bodyLines = trimmedLines.slice(0, sepIndex);
        notices = tail;
      }
    }
  }

  const hasGrepContext = kind === "grep" && typeof args.context === "number" && args.context > 0;
  let itemCount = 0;
  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i]!;
    const len = line.length;
    if (len === 0) continue;
    // Fast-path common ASCII lines without allocating a trimmed copy.
    let start = 0;
    while (start < len) {
      const c = line.charCodeAt(start);
      if (c === 0x20 || c === 0x09) start++;
      else break;
    }
    if (start === len) continue;
    let end = len;
    while (end > start) {
      const c = line.charCodeAt(end - 1);
      if (c === 0x20 || c === 0x09) end--;
      else break;
    }
    const first = line.charCodeAt(start);
    const last = line.charCodeAt(end - 1);
    if (first >= 0x80 || last >= 0x80 || first < 0x20 || last < 0x20) {
      const lineTrimmed = line.trim();
      if (lineTrimmed.length === 0) continue;
      if (hasGrepContext && lineTrimmed === "--") continue;
      itemCount++;
      continue;
    }
    if (
      hasGrepContext
      && end - start === 2
      && first === 0x2d
      && last === 0x2d
    ) {
      continue;
    }
    itemCount++;
  }
  return { bodyLines, notices, itemCount, hasGrepContext };
}

/** Wrap expanded tool output or multiline error lines without ellipsis truncation or blank-line loss. */
export function wrapExpandedLines(
  lines: readonly string[],
  contentWidth: number,
  renderSegment: (segment: string, isFirst: boolean) => string,
): string[] {
  const out: string[] = [];
  const safeContentWidth = Math.max(1, contentWidth);
  for (let i = 0; i < lines.length; i++) {
    const cleaned = cleanTerminalText(lines[i]!);
    if (!cleaned) {
      out.push(renderSegment("", out.length === 0));
      continue;
    }
    const fastW = fastVisibleWidth(cleaned);
    if (fastW >= 0 && fastW <= safeContentWidth) {
      out.push(renderSegment(cleaned, out.length === 0));
      continue;
    }
    const wrapped = wrapTextWithAnsiFast(cleaned, safeContentWidth);
    if (wrapped.length === 0) {
      out.push(renderSegment("", out.length === 0));
    } else {
      for (let j = 0; j < wrapped.length; j++) {
        out.push(renderSegment(wrapped[j]!, out.length === 0));
      }
    }
  }
  return out;
}

/**
 * Derive tool call status from explicit host flags.
 * Settled calls use `!isPartial` so session history replay (which calls `updateResult` without
 * `setArgsComplete`) never stays stuck in a running state.
 */
export function resolveExploreCallStatus(
  state: ExploreCallStatusInput,
  options?: { distinguishPending?: boolean },
): ToolStatus {
  if (!state.isPartial) {
    return state.isError ? "failed" : "completed";
  }
  if (options?.distinguishPending && !state.executionStarted) {
    return "pending";
  }
  return "running";
}
