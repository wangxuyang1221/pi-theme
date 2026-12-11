import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { BashGroup, BashMember } from "../../../shared/ui/bash-groups.js";
import { cleanInlineText, cleanTerminalText, extractResultText } from "../../../shared/ui/explore-output.js";
import { normalizeWidth } from "../../../shared/ui/layout.js";
import { getToolThemeFingerprint } from "../../../shared/ui/theme-fingerprint.js";
import { bashFailureStatus, type ToolStatus } from "../../../shared/ui/tool-status.js";
import { agPaint, fitText } from "./palette.js";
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

export function parseBashOutput(
  raw: string,
  fullOutputFromDetails?: string,
  fullOutputErrorFromDetails?: string,
): ParsedBashOutput {
  const cleaned = cleanTerminalText(raw);
  const rawLines = cleaned ? cleaned.split("\n") : [];
  let exitCode: number | undefined;
  let fullOutputPath = fullOutputFromDetails;
  let fullOutputError = fullOutputErrorFromDetails;

  while (rawLines.length > 0) {
    const tail = rawLines[rawLines.length - 1]!.trim();
    if (!tail) {
      rawLines.pop();
      continue;
    }
    const exitMatch = EXIT_CODE_RE.exec(tail);
    if (exitMatch) {
      exitCode = Number(exitMatch[1]);
      rawLines.pop();
      continue;
    }
    if (TIMEOUT_RE.test(tail) || ABORTED_RE.test(tail)) {
      rawLines.pop();
      continue;
    }
    const showingMatch = SHOWING_LINES_RE.exec(tail);
    if (showingMatch) {
      fullOutputPath ??= showingMatch[1]!.trim();
      rawLines.pop();
      continue;
    }
    const saveErrMatch = SAVE_ERROR_RE.exec(tail);
    if (saveErrMatch) {
      fullOutputError ??= saveErrMatch[1]!.trim();
      rawLines.pop();
      continue;
    }
    break;
  }

  let start = 0;
  while (start < rawLines.length && rawLines[start]!.trim() === "") start++;
  let end = rawLines.length;
  while (end > start && rawLines[end - 1]!.trim() === "") end--;

  const lines: string[] = [];
  let prevBlank = false;
  for (let i = start; i < end; i++) {
    const line = rawLines[i]!;
    const blank = line.trim() === "";
    if (blank && prevBlank) continue;
    lines.push(line);
    prevBlank = blank;
  }

  return { lines, exitCode, fullOutputPath, fullOutputError };
}

function renderBashMember(
  member: BashMember,
  expanded: boolean,
  theme: Theme,
  width: number,
  expandKeys: string,
): string[] {
  const cacheKey = [
    "ag-bash",
    member.cache.identity(member),
    member.commandRevision,
    member.outputRevision,
    member.status,
    width,
    expanded ? "1" : "0",
    expandKeys,
    getToolThemeFingerprint(theme, { syntax: true }),
  ].join("\0");

  return member.cache.lines(cacheKey, () => {
    const paint = agPaint(theme);
    const rail = agRail(paint, width);
    const bodyRoom = Math.max(1, width - agRailWidth(width));
    const rawText = extractResultText(member.content);
    const detailsPath = member.details?.fullOutputPath;
    const detailsErr = (member.details as { fullOutputError?: string } | undefined)?.fullOutputError;
    const parsed = parseBashOutput(rawText, detailsPath, detailsErr);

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

    const cmdLines = (member.command || "").replace(/\r\n?/g, "\n").split("\n");
    const firstCmdRaw = cleanInlineText(cmdLines[0] ?? "");
    const multiLine = cmdLines.length > 1;
    const firstDisplay = !expanded && multiLine ? `${firstCmdRaw} …` : firstCmdRaw;
    const styledCmd = !paint.noColor && firstDisplay
      ? highlightCode(firstDisplay, "bash")[0] ?? firstDisplay
      : firstDisplay;

    const out: string[] = [
      agHeading({
        paint,
        status,
        verb,
        target: styledCmd,
        meta,
        width,
        targetAlreadyStyled: !paint.noColor,
      }),
    ];

    if (expanded && multiLine) {
      for (let i = 1; i < cmdLines.length; i++) {
        const lineText = cmdLines[i] ?? "";
        const highlighted = !paint.noColor ? highlightCode(lineText, "bash")[0] ?? lineText : lineText;
        out.push(fitText(`    ${highlighted}`, width, { ellipsis: "…" }));
      }
    }

    if (parsed.lines.length === 0) {
      if (member.status !== "running" && member.status !== "pending") {
        out.push(fitText(`${rail}${paint.fg("dim", "(no output)")}`, width, { ellipsis: "…" }));
      }
    } else if (!expanded) {
      const hidden = Math.max(0, parsed.lines.length - COLLAPSED_TAIL_LINES);
      if (hidden > 0) {
        out.push(agTruncationRow(theme, width, hidden, hidden === 1 ? "line" : "lines", expandKeys));
      }
      const tail = parsed.lines.slice(-COLLAPSED_TAIL_LINES);
      for (const line of tail) {
        out.push(fitText(`${rail}${paint.fg("toolOutput", line)}`, width, { ellipsis: "…" }));
      }
    } else {
      for (const line of parsed.lines) {
        const painted = paint.fg("toolOutput", line);
        const wrapped = wrapTextWithAnsi(painted, bodyRoom);
        const parts = wrapped.length > 0 ? wrapped : [""];
        for (const part of parts) {
          out.push(fitText(`${rail}${part}`, width, { ellipsis: "…" }));
        }
      }
      const contIndent = " ".repeat(agRailWidth(width));
      if (parsed.fullOutputPath) {
        const chunks = wrapTextWithAnsi(paint.fg("dim", `full output: ${parsed.fullOutputPath}`), bodyRoom);
        for (let i = 0; i < chunks.length; i++) {
          out.push(fitText(`${i === 0 ? rail : contIndent}${chunks[i]!}`, width, { ellipsis: "…" }));
        }
      }
      if (parsed.fullOutputError) {
        const chunks = wrapTextWithAnsi(paint.fg("warning", `full output could not be saved: ${parsed.fullOutputError}`), bodyRoom);
        for (let i = 0; i < chunks.length; i++) {
          out.push(fitText(`${i === 0 ? rail : contIndent}${chunks[i]!}`, width, { ellipsis: "…" }));
        }
      }
    }

    return out;
  });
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
  const active = group.members.filter((m) => m.status !== "pending");
  if (active.length === 0) return [];

  const out: string[] = [];
  for (let i = 0; i < active.length; i++) {
    if (i > 0) out.push("");
    out.push(...renderBashMember(active[i]!, expanded, theme, safeWidth, expandKeys));
  }
  return out;
}
