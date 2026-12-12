import type { BashMember } from "./bash-groups.js";
import { cleanTerminalText, type TerminalStream } from "./explore-output.js";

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
