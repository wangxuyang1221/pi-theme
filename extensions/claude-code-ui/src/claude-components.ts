import { userInfo } from "node:os";
import type { ContextUsage, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { bindingText } from "../../../shared/ui/keybinding-hints.js";
import {
  fitToWidth,
  formatHomePath,
  middleEllipsis,
  normalizeWidth,
  paintBackground,
  paintForeground,
} from "../../../shared/ui/layout.js";
import { tintFakeCursor } from "../../../shared/ui/profile-editor.js";
import { elapsedLabel } from "../../../shared/ui/working-session.js";
import {
  getSpeedBadgeVariants,
  isNoColorEnv,
  paintThemedSpeedBadge,
  selectFittingSpeedVariant,
  type ActiveServiceTier,
  type SpeedIconStyle,
} from "../../../shared/ui/service-tier.js";
import { CLAUDE_RGB, fgRgb, measureWidth, renderShimmerText } from "./claude-palette.js";

const SIDE_INSET = 1;
const CLAUDE_PLACEHOLDER = 'Try "refactor retry backoff"';
const ELLIPSIS_OPTS = { ellipsis: "…" } as const;
const PAD_ELLIPSIS_OPTS = { pad: true, ellipsis: "…" } as const;
const SHORT_ESCAPE_OPTS = { shortEscape: true } as const;

const CLAWD_LINES = [
  " ▐▛███▜▌ ",
  "▝▜█████▛▘",
  "  ▘▘ ▝▝  ",
] as const;

export const CLAUDE_SPINNER_FRAMES = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"] as const;
const CLAUDE_VERBS = [
  "Clauding…",
  "Cogitating…",
  "Synthesizing…",
  "Pondering…",
  "Channeling…",
  "Percolating…",
] as const;

function centerText(text: string, width: number): string {
  const fitted = fitToWidth(text, width, ELLIPSIS_OPTS);
  const w = measureWidth(fitted);
  const left = Math.max(0, Math.floor((width - w) / 2));
  const right = Math.max(0, width - w - left);
  return `${" ".repeat(left)}${fitted}${" ".repeat(right)}`;
}

function splitRowWithWidths(
  left: string,
  lw: number,
  right: string,
  rw: number,
  width: number,
  minGap = 2,
): string {
  if (rw === 0) return fitToWidth(left, width, ELLIPSIS_OPTS);
  if (lw + minGap + rw <= width) {
    return left + " ".repeat(width - lw - rw) + right;
  }
  const roomForLeft = width - rw - minGap;
  if (roomForLeft >= 12) {
    const clippedLeft = fitToWidth(left, roomForLeft, ELLIPSIS_OPTS);
    return clippedLeft + " ".repeat(Math.max(1, width - measureWidth(clippedLeft) - rw)) + right;
  }
  return fitToWidth(left, width, ELLIPSIS_OPTS);
}

export function resolveDisplayUser(): string | undefined {
  try {
    const name = userInfo().username?.trim();
    return name || undefined;
  } catch {
    return undefined;
  }
}

export interface ClaudeHeaderInput {
  width: number;
  version: string;
  cwd: string;
  home?: string;
  userName?: string;
  modelId: string;
  thinking: string;
  branch: string | null;
  keybindings?: Pick<KeybindingsManager, "getKeys">;
  expandKey?: string;
  thinkingKey?: string;
  theme: Theme;
}

export function renderClaudeHeader(input: ClaudeHeaderInput): string[] {
  const safeWidth = normalizeWidth(input.width);
  if (safeWidth === 0) return [];

  const { theme, modelId, thinking, branch } = input;
  const expandKey = input.expandKey ?? bindingText(input.keybindings, "app.tools.expand");
  const thinkingKey = input.thinkingKey ?? bindingText(input.keybindings, "app.thinking.cycle");

  const pad = " ".repeat(SIDE_INSET);
  const boxWidth = Math.min(Math.max(0, safeWidth - SIDE_INSET * 2), 104);
  if (boxWidth < 34) {
    return [
      pad + fitToWidth(
        `${fgRgb(CLAUDE_RGB.terracotta, "✳", theme)} ${theme.bold("Claude Code")} ${theme.fg("dim", `v${input.version}`)}`,
        Math.max(1, safeWidth - SIDE_INSET * 2),
      ),
      "",
    ];
  }

  const border = (text: string) => fgRgb(CLAUDE_RGB.terracotta, text, theme, "accent");
  const borderVert = border("│");
  const inner = boxWidth - 2;
  const title = ` ${theme.bold(fgRgb(CLAUDE_RGB.terracotta, "Claude Code", theme))} ${theme.fg("dim", `v${input.version}`)} `;
  const titleW = measureWidth(title);
  const topRightLen = Math.max(1, inner - 3 - titleW);
  const topLine = `${pad}${border("╭───")}${title}${border(`${"─".repeat(topRightLen)}╮`)}`;
  const bottomLine = `${pad}${border(`╰${"─".repeat(inner)}╯`)}`;

  const dir = formatHomePath(input.cwd, input.home);
  const greetName = input.userName ? ` ${input.userName}` : "";
  const welcome = theme.bold(fgRgb(CLAUDE_RGB.brightWhite, `Welcome back${greetName}!`, theme, "text"));
  const modelLine = `${theme.fg("muted", modelId)}${thinking !== "off" ? theme.fg("dim", ` · ${thinking}`) : ""}`;

  if (safeWidth < 78) {
    const colW = inner - 2;
    const row = (content: string) => `${pad}${borderVert} ${fitToWidth(content, colW, PAD_ELLIPSIS_OPTS)} ${borderVert}`;
    return [
      topLine,
      row(centerText(welcome, colW)),
      row(centerText(fgRgb(CLAUDE_RGB.terracotta, CLAWD_LINES[0], theme), colW)),
      row(centerText(fgRgb(CLAUDE_RGB.terracotta, CLAWD_LINES[1], theme), colW)),
      row(centerText(fgRgb(CLAUDE_RGB.terracotta, CLAWD_LINES[2], theme), colW)),
      row(centerText(modelLine, colW)),
      row(centerText(theme.fg("dim", middleEllipsis(dir, colW)), colW)),
      bottomLine,
      "",
    ];
  }

  const leftW = Math.min(34, Math.max(26, Math.floor((inner - 3) * 0.36)));
  const rightW = inner - leftW - 3;
  const leftRows = [
    centerText(welcome, leftW),
    "",
    centerText(fgRgb(CLAUDE_RGB.terracotta, CLAWD_LINES[0], theme), leftW),
    centerText(fgRgb(CLAUDE_RGB.terracotta, CLAWD_LINES[1], theme), leftW),
    centerText(fgRgb(CLAUDE_RGB.terracotta, CLAWD_LINES[2], theme), leftW),
    centerText(modelLine, leftW),
    centerText(theme.fg("dim", middleEllipsis(dir, leftW)), leftW),
  ];

  const tipTitle = theme.bold(fgRgb(CLAUDE_RGB.terracotta, "Tips for getting started", theme));
  const divider = theme.fg("borderMuted", "─".repeat(Math.max(8, rightW - 2)));
  const sessionTitle = theme.bold(fgRgb(CLAUDE_RGB.terracotta, "Session", theme));
  const branchLabel = branch
    ? `${theme.fg("dim", "git ")}${fgRgb(CLAUDE_RGB.gitPink, ` ${branch}`, theme, "accent")}`
    : theme.fg("dim", "no git branch");
  const cwdBrief = `${theme.fg("dim", "cwd ")}${theme.fg("muted", middleEllipsis(dir, Math.max(10, rightW - 6)))}`;

  const modelTip = thinkingKey
    ? `${theme.fg("muted", "Use ")}${theme.fg("text", "/model")}${theme.fg("muted", " to switch, ")}${theme.fg("text", thinkingKey)}${theme.fg("muted", " for thinking")}`
    : `${theme.fg("muted", "Use ")}${theme.fg("text", "/model")}${theme.fg("muted", " to switch")}`;
  const toolsTip = expandKey
    ? `${theme.fg("muted", "Press ")}${theme.fg("text", expandKey)}${theme.fg("muted", " to expand tools, ")}${theme.fg("text", "!")}${theme.fg("muted", " for bash")}`
    : `${theme.fg("muted", "Use ")}${theme.fg("text", "!")}${theme.fg("muted", " for bash")}`;

  const rightRows = [
    tipTitle,
    modelTip,
    toolsTip,
    divider,
    sessionTitle,
    cwdBrief,
    branchLabel,
  ];

  const sep = theme.fg("borderMuted", "│");
  const body = leftRows.map((left, idx) => {
    const l = fitToWidth(left, leftW, PAD_ELLIPSIS_OPTS);
    const r = fitToWidth(rightRows[idx] ?? "", rightW - 1, PAD_ELLIPSIS_OPTS);
    return `${pad}${borderVert} ${l} ${sep} ${r}${borderVert}`;
  });

  return [topLine, ...body, bottomLine, ""];
}

const MAX_EDITOR_LINE_CACHE = 256;

export interface ClaudeEditorLineCache {
  width: number;
  bashMode: boolean;
  reservedLeftCols: number;
  tintBashCursor: boolean;
  themeKey: string;
  fg: string;
  borderLine: string;
  promptPrefix: string;
  continuationPad: string;
  lastFirstRaw: string | undefined;
  lastFirstEmpty: boolean;
  lastFirstPainted: string;
  continuationPainted: Map<string, string>;
}

export function createClaudeEditorLineCache(): ClaudeEditorLineCache {
  return {
    width: -1,
    bashMode: false,
    reservedLeftCols: -1,
    tintBashCursor: false,
    themeKey: "",
    fg: "",
    borderLine: "",
    promptPrefix: "",
    continuationPad: "",
    lastFirstRaw: undefined,
    lastFirstEmpty: false,
    lastFirstPainted: "",
    continuationPainted: new Map(),
  };
}

export function clearClaudeEditorLineCache(cache: ClaudeEditorLineCache): void {
  cache.width = -1;
  cache.themeKey = "";
  cache.lastFirstRaw = undefined;
  cache.continuationPainted.clear();
}

export function renderClaudeEditorFrame(
  lines: readonly string[],
  bottomBorderIndex: number,
  width: number,
  theme: Theme,
  empty: boolean,
  bashMode: boolean,
  reservedLeftCols = 0,
  tintBashCursor = false,
  lineCache?: ClaudeEditorLineCache,
  themeKey?: string,
): string[] {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0) return [];

  const inner = Math.max(1, safeWidth - SIDE_INSET * 2);
  const pad = " ".repeat(SIDE_INSET);

  let fg: string;
  let borderLine: string;
  let promptPrefix: string;
  let continuationPad: string;

  const canUseLineCache = lineCache !== undefined && themeKey !== undefined;
  if (canUseLineCache) {
    if (
      lineCache.width !== safeWidth
      || lineCache.bashMode !== bashMode
      || lineCache.reservedLeftCols !== reservedLeftCols
      || lineCache.tintBashCursor !== tintBashCursor
      || lineCache.themeKey !== themeKey
    ) {
      const rule = bashMode
        ? fgRgb(CLAUDE_RGB.bashPink, "─".repeat(inner), theme, "bashMode")
        : theme.fg("border", "─".repeat(inner));
      fg = theme.getFgAnsi("text");
      borderLine = fitToWidth(paintForeground(`${pad}${rule}${pad}`, fg), safeWidth);
      if (reservedLeftCols > 0) {
        const glyph = bashMode
          ? theme.bold(fgRgb(CLAUDE_RGB.bashPink, "❯", theme, "bashMode"))
          : theme.bold(fgRgb(CLAUDE_RGB.brightWhite, "❯", theme, "text"));
        promptPrefix = reservedLeftCols >= 3 ? ` ${glyph} ` : ` ${glyph}`;
        continuationPad = " ".repeat(reservedLeftCols);
      } else {
        promptPrefix = "";
        continuationPad = "";
      }
      lineCache.width = safeWidth;
      lineCache.bashMode = bashMode;
      lineCache.reservedLeftCols = reservedLeftCols;
      lineCache.tintBashCursor = tintBashCursor;
      lineCache.themeKey = themeKey;
      lineCache.fg = fg;
      lineCache.borderLine = borderLine;
      lineCache.promptPrefix = promptPrefix;
      lineCache.continuationPad = continuationPad;
      lineCache.lastFirstRaw = undefined;
      lineCache.continuationPainted.clear();
    } else {
      fg = lineCache.fg;
      borderLine = lineCache.borderLine;
      promptPrefix = lineCache.promptPrefix;
      continuationPad = lineCache.continuationPad;
    }
  } else {
    const rule = bashMode
      ? fgRgb(CLAUDE_RGB.bashPink, "─".repeat(inner), theme, "bashMode")
      : theme.fg("border", "─".repeat(inner));
    fg = theme.getFgAnsi("text");
    borderLine = fitToWidth(paintForeground(`${pad}${rule}${pad}`, fg), safeWidth);
    if (reservedLeftCols > 0) {
      const glyph = bashMode
        ? theme.bold(fgRgb(CLAUDE_RGB.bashPink, "❯", theme, "bashMode"))
        : theme.bold(fgRgb(CLAUDE_RGB.brightWhite, "❯", theme, "text"));
      promptPrefix = reservedLeftCols >= 3 ? ` ${glyph} ` : ` ${glyph}`;
      continuationPad = " ".repeat(reservedLeftCols);
    } else {
      promptPrefix = "";
      continuationPad = "";
    }
  }

  const doTint = bashMode && tintBashCursor;
  const paintBashCursorCell = doTint
    ? (cell: string) => fgRgb(CLAUDE_RGB.bashPink, cell, theme, "bashMode")
    : undefined;

  // Normal editor frame: top border (0), first content row (1), optional continuation rows,
  // bottom border (bottomBorderIndex), optional autocomplete menu rows (> bottomBorderIndex).
  if (bottomBorderIndex >= 2 && bottomBorderIndex < lines.length) {
    const result = new Array<string>(lines.length);
    result[0] = borderLine;

    const rawFirst = lines[1] ?? "";
    if (canUseLineCache && lineCache.lastFirstRaw === rawFirst && lineCache.lastFirstEmpty === empty) {
      result[1] = lineCache.lastFirstPainted;
    } else {
      let firstLine = injectClaudePromptWithPrefix(rawFirst, promptPrefix, theme, empty, reservedLeftCols);
      if (paintBashCursorCell) firstLine = tintFakeCursor(firstLine, paintBashCursorCell);
      const paintedFirst = fitToWidth(paintForeground(firstLine, fg), safeWidth);
      result[1] = paintedFirst;
      if (canUseLineCache) {
        lineCache.lastFirstRaw = rawFirst;
        lineCache.lastFirstEmpty = empty;
        lineCache.lastFirstPainted = paintedFirst;
      }
    }

    const contMap = canUseLineCache ? lineCache.continuationPainted : undefined;
    for (let index = 2; index < bottomBorderIndex; index += 1) {
      const rawLine = lines[index] ?? "";
      let painted = contMap?.get(rawLine);
      if (painted === undefined) {
        let body = reservedLeftCols > 0 ? `${continuationPad}${rawLine}` : rawLine;
        if (paintBashCursorCell) body = tintFakeCursor(body, paintBashCursorCell);
        painted = fitToWidth(paintForeground(body, fg), safeWidth);
        if (contMap) {
          if (contMap.size >= MAX_EDITOR_LINE_CACHE) contMap.clear();
          contMap.set(rawLine, painted);
        }
      }
      result[index] = painted;
    }

    result[bottomBorderIndex] = borderLine;

    if (bottomBorderIndex + 1 < lines.length) {
      const selectedBg = theme.getBgAnsi("selectedBg");
      for (let index = bottomBorderIndex + 1; index < lines.length; index += 1) {
        result[index] = paintBackground(paintForeground(lines[index]!, fg), safeWidth, selectedBg);
      }
    }
    return result;
  }

  // Degenerate fallback for unusual border indices (e.g., bottomBorderIndex < 2).
  const rule = bashMode
    ? fgRgb(CLAUDE_RGB.bashPink, "─".repeat(inner), theme, "bashMode")
    : theme.fg("border", "─".repeat(inner));
  const output = [...lines];
  output[0] = `${pad}${rule}${pad}`;
  output[1] = injectClaudePromptWithPrefix(output[1] ?? "", promptPrefix, theme, empty, reservedLeftCols);
  if (reservedLeftCols > 0) {
    for (let index = 2; index < bottomBorderIndex; index += 1) {
      output[index] = `${continuationPad}${output[index] ?? ""}`;
    }
  }
  if (paintBashCursorCell) {
    for (let index = 1; index < bottomBorderIndex; index += 1) {
      output[index] = tintFakeCursor(output[index]!, paintBashCursorCell);
    }
  }
  output[bottomBorderIndex] = `${pad}${rule}${pad}`;

  let selectedBg: string | undefined;
  return output.map((line, index) => {
    if (index > bottomBorderIndex) {
      selectedBg ??= theme.getBgAnsi("selectedBg");
      return paintBackground(paintForeground(line, fg), safeWidth, selectedBg);
    }
    return fitToWidth(paintForeground(line, fg), safeWidth);
  });
}

function injectClaudePromptWithPrefix(
  line: string,
  promptPrefix: string,
  theme: Theme,
  showPlaceholder: boolean,
  reservedLeftCols: number,
): string {
  // When the viewport is too narrow to reserve prompt columns, leave the host line intact
  // so tail characters and cursor are never clipped.
  if (reservedLeftCols === 0) {
    return line;
  }
  // Reserve 3 cols (` ❯ `) when editor paddingX is 0, or 2 cols (` ❯`) when paddingX >= 1
  // already supplies the separating space, keeping exact total width == safeWidth in both cases.
  const prompted = `${promptPrefix}${line}`;
  if (!showPlaceholder) return prompted;

  const prefix = prompted.trimEnd();
  const gap = " ".repeat(Math.max(0, 3 - measureWidth(prefix)));
  return `${prefix}${gap}${theme.fg("dim", CLAUDE_PLACEHOLDER)}`;
}

export interface ClaudeWorkingDetailCache {
  width: number;
  seconds: number;
  tokens: number;
  interruptKey: string;
  theme: Theme;
  themeKey: string;
  detail: string;
  detailWidth: number;
}

export function renderClaudeWorking(
  elapsed: number,
  tokens: number,
  verbIndex: number,
  frameMs: number,
  theme: Theme,
  width: number,
  interruptKey = "",
  detailCache?: ClaudeWorkingDetailCache,
  themeKey?: string,
): string[] {
  const safeWidth = normalizeWidth(width);
  if (safeWidth === 0) return [];

  const tick = Math.floor(elapsed / frameMs);
  const glyph = CLAUDE_SPINNER_FRAMES[tick % CLAUDE_SPINNER_FRAMES.length]!;
  const verb = CLAUDE_VERBS[verbIndex % CLAUDE_VERBS.length]!;
  const spinner = fgRgb(CLAUDE_RGB.terracotta, glyph, theme, "accent");
  const shimmerVerb = renderShimmerText(verb, tick, theme);

  const seconds = Math.floor(Math.max(0, elapsed) / 1000);
  let detail: string;
  let detailWidth: number;
  if (
    detailCache !== undefined
    && themeKey !== undefined
    && detailCache.width === safeWidth
    && detailCache.seconds === seconds
    && detailCache.tokens === tokens
    && detailCache.interruptKey === interruptKey
    && detailCache.theme === theme
    && detailCache.themeKey === themeKey
  ) {
    detail = detailCache.detail;
    detailWidth = detailCache.detailWidth;
  } else {
    const timeText = elapsedLabel(elapsed);
    const detailParts: string[] = [];
    if (safeWidth >= 46 && interruptKey) detailParts.push(`${theme.fg("muted", interruptKey)}${theme.fg("dim", " to interrupt")}`);
    detailParts.push(theme.fg("dim", timeText));
    if (tokens > 0 && safeWidth >= 56) {
      detailParts.push(theme.fg("dim", `↓ ${formatTokenCount(tokens)} tokens`));
    } else if (safeWidth >= 56) {
      detailParts.push(theme.fg("dim", "thinking"));
    }

    detail = `${theme.fg("dim", "(")}${detailParts.join(theme.fg("dim", " · "))}${theme.fg("dim", ")")}`;
    detailWidth = measureWidth(detail);
    if (detailCache !== undefined && themeKey !== undefined) {
      detailCache.width = safeWidth;
      detailCache.seconds = seconds;
      detailCache.tokens = tokens;
      detailCache.interruptKey = interruptKey;
      detailCache.theme = theme;
      detailCache.themeKey = themeKey;
      detailCache.detail = detail;
      detailCache.detailWidth = detailWidth;
    }
  }

  const line = ` ${spinner} ${shimmerVerb} ${detail}`;
  // ` ${spinner} ` (3 cols) + `verb` (single-cell ASCII + `…`) + ` ` (1 col) + `detailWidth`.
  if (4 + verb.length + detailWidth <= safeWidth) {
    return [line];
  }
  return [fitToWidth(line, safeWidth)];
}

export function claudeWorkingFrameKey(elapsed: number, frameMs: number, tokens: number): string {
  const tick = Math.floor(elapsed / frameMs);
  const seconds = Math.floor(elapsed / 1000);
  return `claude:${tick}:${seconds}:${tokens}`;
}

export interface ClaudeFooterInput {
  width: number;
  modelId: string;
  thinking: string;
  branch: string | null;
  contextPercent: number | null | undefined;
  rate?: string;
  bashMode: boolean;
  status?: string;
  statusSanitized?: boolean;
  speed?: { tier: ActiveServiceTier; iconStyle: SpeedIconStyle };
  keybindings?: Pick<KeybindingsManager, "getKeys">;
  thinkingKey?: string;
  interruptKey?: string;
  theme: Theme;
}

export function renderClaudeFooter(input: ClaudeFooterInput): string[] {
  const safeWidth = normalizeWidth(input.width);
  if (safeWidth === 0) return [];

  const { theme, modelId, thinking, branch, contextPercent, rate, bashMode, speed } = input;
  const thinkingKey = input.thinkingKey ?? bindingText(input.keybindings, "app.thinking.cycle");
  const interruptKey = input.interruptKey ?? bindingText(input.keybindings, "app.interrupt", SHORT_ESCAPE_OPTS);
  const status = input.status
    ? (input.statusSanitized ? input.status : stripTerminalSequences(input.status).replace(/\s+/gu, " ").trim())
    : undefined;

  const inner = Math.max(1, safeWidth - SIDE_INSET * 2);
  const pad = " ".repeat(SIDE_INSET);
  const compact = inner < 84;
  const noColor = isNoColorEnv();
  const sep = noColor ? " · " : theme.fg("dim", " · ");

  let left: string;
  if (bashMode) {
    const cancelSuffix = compact || !interruptKey ? "" : ` · ${interruptKey} to cancel`;
    left = noColor
      ? ` ! for bash mode${cancelSuffix}`
      : ` ${fgRgb(CLAUDE_RGB.bashPink, "! for bash mode", theme, "bashMode")}${cancelSuffix ? theme.fg("dim", cancelSuffix) : ""}`;
  } else if (thinking === "off") {
    const offText = thinkingKey ? `? for shortcuts · ${thinkingKey} thinking off` : "? for shortcuts · thinking off";
    left = noColor ? ` ${offText}` : ` ${theme.fg("dim", offText)}`;
  } else {
    const modeText = compact || !thinkingKey
      ? `⏵⏵ thinking: ${thinking}`
      : `⏵⏵ thinking: ${thinking} (${thinkingKey} to cycle)`;
    left = noColor ? ` ${modeText}` : ` ${fgRgb(CLAUDE_RGB.modePurple, modeText, theme, "accent")}`;
  }

  const rightParts: string[] = [noColor ? modelId : theme.fg("muted", modelId)];
  let baseRightW = measureWidth(modelId) + 1;
  if (branch) {
    const branchRaw = ` ${branch}`;
    rightParts.push(noColor ? branchRaw : fgRgb(CLAUDE_RGB.gitPink, branchRaw, theme, "accent"));
    baseRightW += 3 + measureWidth(branchRaw);
  }
  if (contextPercent !== null && contextPercent !== undefined && Number.isFinite(contextPercent)) {
    const leftPct = Math.round(100 - Math.max(0, Math.min(100, contextPercent)));
    const ctxLabel = compact ? `${leftPct}%` : `Context left: ${leftPct}%`;
    const tone: "dim" | "warning" | "error" = leftPct <= 10 ? "error" : leftPct <= 25 ? "warning" : "dim";
    rightParts.push(noColor ? ctxLabel : theme.fg(tone, ctxLabel));
    baseRightW += 3 + ctxLabel.length;
  }
  if (rate) {
    rightParts.push(noColor ? rate : theme.fg(rate === "-- t/s" ? "dim" : "muted", rate));
    baseRightW += 3 + measureWidth(rate);
  }

  const leftW = measureWidth(left);
  let rightW = baseRightW;
  let passiveSpeed: string | undefined;
  let passiveSpeedW = 0;

  if (speed) {
    const badge = getSpeedBadgeVariants(speed.tier, speed.iconStyle)!;
    // Inserting the speed badge into `rightParts` adds `sep` (3 cols) + badge width.
    const availableForBadge = inner - leftW - 2 - baseRightW - 3;
    const inlineVariant = selectFittingSpeedVariant(badge, availableForBadge);
    if (inlineVariant) {
      const painted = paintThemedSpeedBadge(speed.tier, inlineVariant, theme, speed.iconStyle);
      rightParts.splice(1, 0, painted);
      rightW = baseRightW + 3 + measureWidth(badge[inlineVariant]);
    } else {
      const overflowMax = Math.max(0, safeWidth - SIDE_INSET - 1);
      const overflowVariant = selectFittingSpeedVariant(badge, overflowMax) ?? selectFittingSpeedVariant(badge, safeWidth);
      if (overflowVariant) {
        passiveSpeed = paintThemedSpeedBadge(speed.tier, overflowVariant, theme, speed.iconStyle);
        passiveSpeedW = measureWidth(badge[overflowVariant]);
      }
    }
  }

  const right = `${rightParts.join(sep)} `;
  const mainRow = `${pad}${splitRowWithWidths(left, leftW, right, rightW, inner, 2)}`;
  const lines = [safeWidth >= 2 ? mainRow : fitToWidth(mainRow, safeWidth)];
  if (passiveSpeed) {
    const lead = safeWidth >= passiveSpeedW + SIDE_INSET + 1 ? `${pad} ` : "";
    lines.push(`${lead}${passiveSpeed}`);
  }
  if (status) lines.push(fitToWidth(noColor ? `${pad} ${status}` : theme.fg("muted", `${pad} ${status}`), safeWidth));
  return lines;
}

function formatTokenCount(tokens: number): string {
  if (tokens < 1000) return `${tokens}`;
  return `${(tokens / 1000).toFixed(1)}k`;
}

export type ClaudeContextUsage = Pick<ContextUsage, "percent">;
