import type { BashMember } from "./bash-groups.js";
import { sanitizeDiffSource } from "./diff-source.js";
import { cleanTerminalText, type TerminalStream } from "./explore-output.js";

export const MAX_BASH_WARNING_ERROR_CODEPOINTS = 256;
export const BASH_EXIT_CODE_RE = /^Command exited with code (-?[1-9]\d*)$/u;
export const BASH_TIMEOUT_RE = /^Command timed out after \d+(?:\.\d+)? seconds$/u;
export const BASH_EXTENDED_TIMEOUT_RE = /^Command timed out after \d+(?:\.\d+)? seconds\. The shell exited with code -?\d+ after \d+(?:\.\d+)? seconds, but background processes it started kept writing output until the timeout\.$/u;
export const BASH_FOOTER_RE = /^\[Showing (?:lines \d+-\d+ of \d+(?: \([^\n()]+ limit\))?|last [^\n()]+ of line \d+ \(line is [^\n()]+\))\. (Full output: |Could not save the full output: )([\s\S]*)\]$/u;

export interface ParsedBashDiagnostic {
  readonly kind: "short" | "extended";
  readonly title?: { readonly text: string; readonly warning: boolean; readonly exitCode?: string };
  readonly bodyEnd: number;
}

export interface ParsedBashFooter {
  readonly kind: "path" | "error";
  readonly rawValue: string;
  readonly start: number;
  readonly end: number;
  readonly singleLine: boolean;
}

export interface BashRawTail {
  readonly diagnostic?: ParsedBashDiagnostic;
  readonly footerAtEnd?: ParsedBashFooter;
  readonly footerBeforeDiag?: ParsedBashFooter;
}

export function cleanBashWarningValue(text: string, maxCodePoints?: number): string {
  const sanitized = cleanTerminalText(sanitizeDiffSource(text))
    .replace(/[\r\n\u2028\u2029]+/gu, " ")
    .trim();
  if (!maxCodePoints || sanitized.length <= maxCodePoints) return sanitized;
  const points = Array.from(sanitized);
  return points.length > maxCodePoints ? `${points.slice(0, maxCodePoints).join("")}…` : sanitized;
}

export function parseBashDiagnostic(lines: readonly string[]): ParsedBashDiagnostic | undefined {
  if (!lines.length) return undefined;
  const last = lines.at(-1) ?? "";
  if (lines.length > 1 && lines.at(-2) !== "") return undefined;
  const bodyEnd = Math.max(0, lines.length - 2);
  if (last === "Command aborted") return { kind: "short", title: { text: "Interrupted", warning: true }, bodyEnd };
  if (BASH_TIMEOUT_RE.test(last)) return { kind: "short", title: { text: `Error: ${last}`, warning: true }, bodyEnd };
  const exit = BASH_EXIT_CODE_RE.exec(last);
  if (exit) return { kind: "short", title: { text: `Error: Exit code ${exit[1]}`, warning: false, exitCode: exit[1] }, bodyEnd };
  if (last === "Command terminated without an exit code" || BASH_EXTENDED_TIMEOUT_RE.test(last)) {
    return { kind: "extended", bodyEnd };
  }
  return undefined;
}

export function parseBashFooter(lines: readonly string[], limit = lines.length): ParsedBashFooter | undefined {
  let end = limit;
  while (end > 0 && !lines[end - 1]!.trim()) end--;
  if (end === 0 || !lines[end - 1]!.endsWith("]")) return undefined;
  for (let start = end - 1; start >= 0; start--) {
    const line = lines[start]!;
    if (!line.startsWith("[Showing ")) continue;
    if (start > 0 && lines[start - 1]!.trim() !== "") continue;
    const candidate = start === end - 1 ? line : lines.slice(start, end).join("\n");
    const match = BASH_FOOTER_RE.exec(candidate);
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

export function extractBashRawTail(rawLines: readonly string[], cleanLines: readonly string[]): BashRawTail {
  if (!cleanLines.length) return {};
  const diagnostic = parseBashDiagnostic(cleanLines);
  const rawDiag = parseBashDiagnostic(rawLines);
  const resolveFooter = (cleanLimit: number, rawLimit: number): ParsedBashFooter | undefined => {
    const cleanFooter = parseBashFooter(cleanLines, cleanLimit);
    const rawFooter = parseBashFooter(rawLines, rawLimit);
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

/** Adjacent blank lines collapse after trimming the capture, before optional common dedent. */
export function normalizeShellLines(lines: readonly string[], dedent: boolean): string[] {
  const body: string[] = [];
  let blank: string | undefined;
  let indent = Infinity;
  for (const line of lines) {
    const content = line.trimStart();
    if (!content) {
      if (body.length) blank ??= line;
      continue;
    }
    if (blank !== undefined) body.push(blank);
    blank = undefined;
    body.push(line);
    if (dedent && indent > 0) indent = Math.min(indent, line.length - content.length);
  }
  return dedent && indent > 0 && body.length ? body.map(line => line.slice(indent)) : body;
}

interface ExpandedRows {
  readonly width: number;
  readonly style: string;
  readonly source: readonly string[];
  readonly ends: number[];
  readonly rows: string[];
}

export interface ShellStream extends TerminalStream {
  expandedRows?: ExpandedRows;
}

export function clearShellStream(stream: ShellStream): void {
  stream.expandedRows = undefined;
  stream.cleanPrefix = undefined;
}

export function activeStream(member: BashMember): ShellStream | undefined {
  if (member.status === "running" && member.cache.active) return member;
  clearShellStream(member);
  return undefined;
}

/** Block boundaries reset Pi's terminal parser in the Codex and Claude layouts. */
export function cleanShellBlocks(blocks: readonly string[], stream?: ShellStream): string {
  if (blocks.length === 1) return cleanTerminalText(blocks[0]!, stream);
  if (stream) stream.cleanPrefix = undefined;
  return blocks.map(block => cleanTerminalText(block)).join("\n");
}

/**
 * Reuse only the prefix of normalized lines actually painted by this view. In particular,
 * a collapsed update can skip any number of revisions, and Pi may replace a rolling tail.
 * Each line is painted independently. The first line may have a different connector.
 */
export function expandedShellRows(
  stream: ShellStream | undefined,
  source: readonly string[],
  width: number,
  style: string,
  paint: (line: string, first: boolean) => string[],
): string[] {
  const previous = stream?.expandedRows;
  let unchanged = 0;
  if (previous?.width === width && previous.style === style) {
    while (unchanged < source.length && previous.source[unchanged] === source[unchanged]) unchanged++;
  }
  const ends = previous?.ends.slice(0, unchanged) ?? [];
  const rows = unchanged ? previous!.rows.slice(0, ends[unchanged - 1]) : [];
  for (let i = unchanged; i < source.length; i++) {
    for (const row of paint(source[i]!, i === 0)) rows.push(row);
    ends.push(rows.length);
  }
  // Keep a single frame only while the tool is running. Never index historical partial lines.
  if (stream) stream.expandedRows = { width, style, source, ends, rows };
  return rows;
}
