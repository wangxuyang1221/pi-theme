import { highlightCode, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  activeStream,
  BASH_EXIT_CODE_RE,
  BASH_EXTENDED_TIMEOUT_RE,
  BASH_TIMEOUT_RE,
  cleanBashWarningValue,
  expandedShellRows,
  MAX_BASH_WARNING_ERROR_CODEPOINTS,
  normalizeShellLines,
  parseBashFooter,
  type ShellStream,
} from "../../../shared/ui/shell-output.js";
import type { BashGroup, BashMember } from "../../../shared/ui/bash-groups.js";
import { cleanInlineText, cleanTerminalText, extractResultText } from "../../../shared/ui/explore-output.js";
import {
  normalizeWidth,
  wrapTextWithAnsiFast,
} from "../../../shared/ui/layout.js";
import { getToolThemeFingerprint } from "../../../shared/ui/theme-fingerprint.js";
import { bashFailureStatus, type ToolStatus } from "../../../shared/ui/tool-status.js";
import { agPaint, fitText } from "./palette.js";
import { agHeading, agRail, agRailWidth, agTruncationRow } from "./tool-grammar.js";

const COLLAPSED_TAIL_LINES = 3;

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
  stream?: ShellStream,
): ParsedBashOutput {
  const cleaned = cleanTerminalText(raw, stream);
  const rawLines = cleaned ? cleaned.split("\n") : [];
  let exitCode: number | undefined;
  let fullOutputPath = fullOutputFromDetails ? cleanBashWarningValue(fullOutputFromDetails) || undefined : undefined;
  let fullOutputError = fullOutputErrorFromDetails
    ? cleanBashWarningValue(fullOutputErrorFromDetails, MAX_BASH_WARNING_ERROR_CODEPOINTS) || undefined
    : undefined;

  while (rawLines.length > 0 && !rawLines[rawLines.length - 1]!.trim()) {
    rawLines.pop();
  }
  // Keep Pi's extended background-process timeout diagnostic in the body so its exit code and reason remain visible.
  let extendedDiagnostic: string | undefined;
  if (rawLines.length > 0 && BASH_EXTENDED_TIMEOUT_RE.test(rawLines[rawLines.length - 1]!.trim())) {
    extendedDiagnostic = rawLines.pop()!;
  }

  while (rawLines.length > 0) {
    const tail = rawLines[rawLines.length - 1]!.trim();
    if (!tail) {
      rawLines.pop();
      continue;
    }
    const exitMatch = BASH_EXIT_CODE_RE.exec(tail);
    if (exitMatch) {
      exitCode = Number(exitMatch[1]);
      rawLines.pop();
      continue;
    }
    if (tail === "Command aborted" || BASH_TIMEOUT_RE.test(tail)) {
      rawLines.pop();
      continue;
    }
    const footer = parseBashFooter(rawLines);
    if (footer) {
      if (footer.kind === "path") {
        fullOutputPath ??= cleanBashWarningValue(footer.rawValue) || undefined;
      } else {
        fullOutputError ??= cleanBashWarningValue(footer.rawValue, MAX_BASH_WARNING_ERROR_CODEPOINTS) || undefined;
      }
      rawLines.splice(footer.start, footer.end - footer.start);
      continue;
    }
    break;
  }

  if (extendedDiagnostic !== undefined) {
    if (rawLines.length > 0) rawLines.push("");
    rawLines.push(extendedDiagnostic);
  }

  const lines = normalizeShellLines(rawLines, false);
  return { lines, exitCode, fullOutputPath, fullOutputError };
}

export function appendBashFooterNotices(
  out: string[],
  parsed: Pick<ParsedBashOutput, "fullOutputPath" | "fullOutputError">,
  paint: { fg(token: ThemeColor, text: string): string },
  width: number,
  rail: string,
  bodyRoom: number,
): void {
  const contIndent = " ".repeat(agRailWidth(width));
  if (parsed.fullOutputPath) {
    const chunks = wrapTextWithAnsiFast(paint.fg("dim", `full output: ${parsed.fullOutputPath}`), bodyRoom);
    for (let i = 0; i < chunks.length; i++) {
      out.push(fitText(`${i === 0 ? rail : contIndent}${chunks[i]!}`, width, { ellipsis: "…" }));
    }
  }
  if (parsed.fullOutputError) {
    const chunks = wrapTextWithAnsiFast(paint.fg("warning", `full output could not be saved: ${parsed.fullOutputError}`), bodyRoom);
    for (let i = 0; i < chunks.length; i++) {
      out.push(fitText(`${i === 0 ? rail : contIndent}${chunks[i]!}`, width, { ellipsis: "…" }));
    }
  }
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
    member.details ? member.cache.identity(member.details) : -1,
    member.status,
    width,
    expanded ? "1" : "0",
    expandKeys,
    getToolThemeFingerprint(theme, { syntax: true }),
  ].join("\0");

  const compute = () => {
    const paint = agPaint(theme);
    const rail = agRail(paint, width);
    const bodyRoom = Math.max(1, width - agRailWidth(width));
    const rawText = extractResultText(member.content);
    const detailsPath = member.details?.fullOutputPath;
    const detailsErr = (member.details as { fullOutputError?: string } | undefined)?.fullOutputError;
    const parsed = parseBashOutput(rawText, detailsPath, detailsErr, activeStream(member));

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

    const cmdLines = member.command.split(/\r\n?|\n/u, expanded ? undefined : 2);
    const firstCmdRaw = cleanInlineText(cmdLines[0] ?? "");
    const multiLine = cmdLines.length > 1;
    const firstDisplay = !expanded && multiLine ? `${firstCmdRaw} …` : firstCmdRaw;
    const syntaxKey = ["ag-command", member.cache.identity(member), member.commandRevision, expanded,
      getToolThemeFingerprint(theme, { syntax: true })].join("\0");
    const highlight = () => (expanded ? [firstDisplay, ...cmdLines.slice(1)] : [firstDisplay]).map(line =>
      paint.noColor || !line ? line : highlightCode(line, "bash")[0] ?? line);
    const styled = member.cache.linesForRevision(
      `ag-command\0${member.cache.identity(member)}`,
      member.commandRevision,
      syntaxKey,
      highlight,
    );

    const out: string[] = [
      agHeading({
        paint,
        status,
        verb,
        target: styled[0]!,
        meta,
        width,
        targetAlreadyStyled: !paint.noColor,
      }),
    ];

    if (expanded && multiLine) {
      for (let i = 1; i < cmdLines.length; i++) {
        const highlighted = styled[i]!;
        out.push(fitText(`    ${highlighted}`, width, { ellipsis: "…" }));
      }
    }

    if (parsed.lines.length === 0 && !parsed.fullOutputPath && !parsed.fullOutputError) {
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
      if (parsed.lines.length === 0) {
        appendBashFooterNotices(out, parsed, paint, width, rail, bodyRoom);
      }
    } else {
      const rows = expandedShellRows(activeStream(member), parsed.lines, width,
        rail + paint.fg("toolOutput", "x"), line =>
          wrapTextWithAnsiFast(paint.fg("toolOutput", line), bodyRoom).map(part =>
            fitText(rail + part, width, { ellipsis: "…" })));
      for (const row of rows) out.push(row);
      appendBashFooterNotices(out, parsed, paint, width, rail, bodyRoom);
    }

    return out;
  };
  return member.cache.linesForRevision(`ag-bash\0${member.cache.identity(member)}`, member.outputRevision, cacheKey, compute);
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
    for (const row of renderBashMember(active[i]!, expanded, theme, safeWidth, expandKeys)) out.push(row);
  }
  return out;
}
