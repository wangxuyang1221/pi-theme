import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import { canMemoizeTheme, getEditSyntaxFingerprint, hasOwnThemeMethodOverride } from "./syntax-palette.js";
import { isNoColor } from "./tool-preview-lines.js";

export { canMemoizeTheme };

const TOOL_FG_TOKENS: readonly ThemeColor[] = [
  "text",
  "dim",
  "muted",
  "accent",
  "success",
  "warning",
  "error",
  "toolTitle",
  "toolOutput",
  "thinkingHigh",
  "borderMuted",
  "mdCode",
];

const TOOL_BG_TOKENS: readonly ThemeBg[] = [
  "toolPendingBg",
  "toolSuccessBg",
  "toolErrorBg",
  "selectedBg",
];

const MAX_INTERNED_SIGNATURES = 4096;

const themeIdByInstance = new WeakMap<Theme, string>();
const themeIdByPayload = new Map<string, string>();
let nextThemeId = 0;

export interface ThemeFingerprintOptions {
  syntax?: boolean;
  extra?: string;
}

function internThemePayload(payload: string): string {
  let id = themeIdByPayload.get(payload);
  if (id === undefined) {
    if (themeIdByPayload.size >= MAX_INTERNED_SIGNATURES) {
      themeIdByPayload.clear();
    }
    id = `t${nextThemeId++}`;
    themeIdByPayload.set(payload, id);
  }
  return id;
}

function computeStaticThemePayload(theme: Theme): string {
  const mode = typeof theme.getColorMode === "function" ? theme.getColorMode() : "truecolor";
  let fg = "";
  for (let i = 0; i < TOOL_FG_TOKENS.length; i++) {
    fg += theme.fg(TOOL_FG_TOKENS[i]!, "x");
  }
  const diffFg = typeof theme.getFgAnsi === "function" ? theme.getFgAnsi("toolDiffContext") : "";
  let bg = "";
  if (typeof theme.getBgAnsi === "function") {
    bg = theme.getBgAnsi(TOOL_BG_TOKENS[0]!);
    for (let i = 1; i < TOOL_BG_TOKENS.length; i++) {
      bg += `\0${theme.getBgAnsi(TOOL_BG_TOKENS[i]!)}`;
    }
  }
  return `${mode}\0${theme.name ?? ""}\0${fg}\0${diffFg}\0${bg}`;
}

/**
 * Complete value fingerprint of every theme attribute that tool and codemode
 * renderers depend on, ensuring mounted cached views stay byte-identical to
 * fresh views after single-token or color-mode theme switches.
 */
export function getToolThemeFingerprint(
  theme: Theme,
  options: ThemeFingerprintOptions = {},
): string {
  let baseId = theme && typeof theme === "object" ? themeIdByInstance.get(theme) : undefined;
  if (baseId !== undefined && hasOwnThemeMethodOverride(theme)) {
    themeIdByInstance.delete(theme);
    baseId = undefined;
  }
  if (baseId === undefined) {
    baseId = internThemePayload(computeStaticThemePayload(theme));
    if (canMemoizeTheme(theme)) themeIdByInstance.set(theme, baseId);
  }

  const noColor = isNoColor() ? "1" : "0";
  const appearance = theme.appearance ?? "";
  const bold = theme.bold("x");
  const boldTag = bold === "\x1b[1mx\x1b[22m" ? "b1" : bold === "x" ? "b0" : `:${bold}`;
  const syntax = options.syntax ? getEditSyntaxFingerprint(theme) : "";
  const extra = options.extra ?? "";

  if (extra.length === 0) {
    return syntax.length === 0
      ? `${baseId}|${noColor}|${appearance}|${boldTag}`
      : `${baseId}|${noColor}|${appearance}|${boldTag}|${syntax}`;
  }
  return `${baseId}|${noColor}|${appearance}|${boldTag}|${syntax}\0${extra}`;
}
