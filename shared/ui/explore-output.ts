import { stripTerminalSequences, wrapTextWithAnsi } from "@earendil-works/pi-tui";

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

const EXPLORE_EMPTY_SENTINEL: Record<ExploreToolKind, string> = {
  grep: "No matches found",
  find: "No files found matching pattern",
  ls: "(empty directory)",
};

/** Strip ANSI/terminal sequences and unsafe control/bidi code points while expanding tabs to 2 spaces. */
export function cleanTerminalText(text: string): string {
  return stripTerminalSequences(text)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ud800-\udfff\u202a-\u202e\u2066-\u2069\ufff9-\ufffb]/gu, "")
    .replace(/\t/gu, "  ");
}

/** Sanitize a single-line inline display string. */
export function cleanInlineText(text: string): string {
  return cleanTerminalText(text)
    .replace(/[\r\n]+/gu, " ")
    .trim();
}

/** Concatenate all text blocks from a Pi tool result content array. */
export function extractResultText(content: readonly { type: string; text?: string }[] | undefined): string {
  return (content ?? [])
    .filter(block => block.type === "text" && typeof block.text === "string")
    .map(block => block.text!)
    .join("\n");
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
  const normalized = raw.replace(/\r\n/gu, "\n");
  const trimmed = normalized.trim();
  if (!trimmed) {
    return { bodyLines: [], notices: [], itemCount: 0, hasGrepContext: false };
  }
  if (!hasTruncationMetadata(details) && trimmed === EXPLORE_EMPTY_SENTINEL[kind]) {
    return { emptySentinel: trimmed, bodyLines: [], notices: [], itemCount: 0, hasGrepContext: false };
  }

  let bodyLines = normalized.split("\n");
  let notices: string[] = [];
  if (hasTruncationMetadata(details)) {
    const trimmedLines = normalized.trimEnd().split("\n");
    const sepIndex = trimmedLines.lastIndexOf("");
    if (sepIndex > 0) {
      const tail = trimmedLines.slice(sepIndex + 1).map(cleanInlineText).filter(Boolean);
      if (tail.length > 0 && tail.every(line => line.startsWith("[") && line.endsWith("]"))) {
        bodyLines = trimmedLines.slice(0, sepIndex);
        notices = tail;
      }
    }
  }

  const hasGrepContext = kind === "grep" && typeof args.context === "number" && args.context > 0;
  const itemCount = bodyLines.filter((line) => {
    const lineTrimmed = line.trim();
    if (lineTrimmed.length === 0) return false;
    return !(hasGrepContext && lineTrimmed === "--");
  }).length;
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
  for (const line of lines) {
    const cleaned = cleanTerminalText(line);
    const wrapped = cleaned ? wrapTextWithAnsi(cleaned, safeContentWidth) : [""];
    for (const segment of wrapped.length > 0 ? wrapped : [""]) {
      out.push(renderSegment(segment, out.length === 0));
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
