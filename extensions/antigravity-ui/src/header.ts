import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { bindingText } from "../../../shared/ui/keybinding-hints.js";
import { formatHomePath, middleEllipsis, normalizeWidth } from "../../../shared/ui/layout.js";
import type { HeaderOptions } from "../../../shared/ui/ui-options.js";
import { EMBLEM_WIDTH, renderEmblemLines } from "./emblem.js";
import { joinFittingHints } from "./hints.js";
import {
  agPaint,
  colorModeOf,
  fitTextNoColor,
  getStaticThemeToken,
  isNoColor,
  measureWidth,
  thinkingTokenOf,
  type ColorMode,
} from "./palette.js";

const HEADER_TOKENS: readonly ThemeColor[] = [
  "borderAccent",
  "text",
  "muted",
  "dim",
  "accent",
  "mdCode",
  "thinkingOff",
  "thinkingMinimal",
  "thinkingLow",
  "thinkingMedium",
  "thinkingHigh",
  "thinkingXhigh",
  "thinkingMax",
];

function headerLiveThemeKey(theme: Theme, mode: ColorMode): string {
  let out = `${mode}\0${theme.appearance ?? "dark"}`;
  for (let i = 0; i < HEADER_TOKENS.length; i++) {
    out += `\0${theme.fg(HEADER_TOKENS[i]!, "x")}`;
  }
  out += `\0${theme.bold("x")}`;
  return out;
}

interface CachedHeaderFrame {
  width: number;
  modelId: string;
  thinking: string;
  branch: string | null;
  thinkingKey: string;
  expandKey: string;
  noColor: boolean;
  colorMode: ColorMode;
  appearance: string;
  themeToken: object | null | undefined;
  liveThemeKey: string;
  lines: string[];
}

/**
 * Antigravity CLI borderless 5-line prism cockpit header (wide >= 80, medium 60-79,
 * narrow 28-59, tiny < 28). Emits no outer blank lines because Pi wraps headerContainer
 * with top and bottom Spacer(1).
 */
export class AntigravityHeader implements Component {
  private cached?: CachedHeaderFrame;

  constructor(private readonly options: HeaderOptions) {}

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];

    const theme = this.options.getTheme();
    const keybindings = this.options.getKeybindings?.();
    const modelId = this.options.getModelId() ?? "No model";
    const thinking = this.options.getThinkingLevel();
    const branch = this.options.getBranch?.() ?? null;
    const thinkingKey = safeWidth >= 60 ? bindingText(keybindings, "app.thinking.cycle") : "";
    const expandKey = safeWidth >= 80 ? bindingText(keybindings, "app.tools.expand") : "";

    const noColor = isNoColor();
    const colorMode: ColorMode = noColor ? "truecolor" : colorModeOf(theme);
    const appearance = noColor ? "" : (theme.appearance ?? "dark");
    const themeToken = noColor ? null : getStaticThemeToken(theme);
    const liveThemeKey = themeToken === undefined ? headerLiveThemeKey(theme, colorMode) : "";

    const prev = this.cached;
    if (
      prev !== undefined
      && prev.width === safeWidth
      && prev.modelId === modelId
      && prev.thinking === thinking
      && prev.branch === branch
      && prev.thinkingKey === thinkingKey
      && prev.expandKey === expandKey
      && prev.noColor === noColor
      && prev.colorMode === colorMode
      && prev.appearance === appearance
      && prev.themeToken === themeToken
      && prev.liveThemeKey === liveThemeKey
    ) {
      return prev.lines.slice();
    }

    const paint = agPaint(theme);
    const homePath = formatHomePath(this.options.cwd, this.options.home);
    const version = this.options.version;
    let lines: string[];

    if (safeWidth < 28) {
      lines = [
        fitTextNoColor(
          `${paint.bold(paint.fg("accent", "▴"))} ${paint.bold(paint.fg("borderAccent", "Pi"))} ${paint.fg("dim", `v${version}`)}`,
          safeWidth,
          noColor,
          { ellipsis: "…" },
        ),
      ];
    } else if (safeWidth < 60) {
      const title = `${paint.bold(paint.fg("accent", "▴"))} ${paint.bold(paint.fg("borderAccent", "Pi"))} ${paint.fg("dim", `v${version} · antigravity-ui`)}`;
      const branchPart = branch ? ` ${paint.fg("mdCode", `⎇ ${branch}`)}` : "";
      const prefix = `${paint.fg("text", modelId)}${paint.fg("dim", " · ")}`;
      const pathRoom = Math.max(8, safeWidth - measureWidth(prefix) - (branchPart ? measureWidth(branchPart) : 0));
      const meta = `${prefix}${paint.fg("muted", middleEllipsis(homePath, pathRoom))}${branchPart}`;
      lines = [
        fitTextNoColor(title, safeWidth, noColor, { ellipsis: "…" }),
        fitTextNoColor(meta, safeWidth, noColor, { ellipsis: "…" }),
      ];
    } else {
      const wide = safeWidth >= 80;
      const gap = wide ? "   " : "  ";
      const rightWidth = Math.max(10, safeWidth - EMBLEM_WIDTH - gap.length);
      const emblem = renderEmblemLines(paint.colorMode, noColor);
      const thinkingColor = thinking === "off" ? "dim" : thinkingTokenOf(thinking);

      let rightRows: string[];
      if (wide) {
        const branchSuffix = branch ? `  ${paint.fg("mdCode", `⎇ ${branch}`)}` : "";
        const cwdRoom = Math.max(10, rightWidth - 9 - (branchSuffix ? measureWidth(branchSuffix) : 0));
        const hints = joinFittingHints(
          paint,
          [
            { key: "/", label: "Commands" },
            { key: "@", label: "Files" },
            { key: "!", label: "Shell" },
            { key: thinkingKey, label: "Thinking" },
            { key: expandKey, label: "Expand" },
          ],
          rightWidth,
        );
        rightRows = [
          `${paint.bold(paint.fg("borderAccent", "Welcome to Pi"))}  ${paint.fg("dim", `v${version}`)}`,
          paint.fg("dim", "antigravity-ui · Pi Coding Agent"),
          `${paint.fg("dim", "model    ")}${paint.fg("text", modelId)}${paint.fg("dim", " · thinking ")}${paint.fg(thinkingColor, thinking)}`,
          `${paint.fg("dim", "cwd      ")}${paint.fg("muted", middleEllipsis(homePath, cwdRoom))}${branchSuffix}`,
          hints,
        ];
      } else {
        const compactBranch = branch ? ` ${paint.fg("mdCode", `⎇ ${branch}`)}` : "";
        const cwdRoom = Math.max(10, rightWidth - (compactBranch ? measureWidth(compactBranch) : 0));
        const hints = joinFittingHints(
          paint,
          [
            { key: "/", label: "Commands" },
            { key: "!", label: "Shell" },
            { key: thinkingKey, label: "Thinking" },
          ],
          rightWidth,
        );
        rightRows = [
          `${paint.bold(paint.fg("borderAccent", "Welcome to Pi"))}  ${paint.fg("dim", `v${version}`)}`,
          paint.fg("dim", "antigravity-ui"),
          `${paint.fg("text", modelId)}${paint.fg("dim", " · ")}${paint.fg(thinkingColor, thinking)}`,
          `${paint.fg("muted", middleEllipsis(homePath, cwdRoom))}${compactBranch}`,
          hints,
        ];
      }

      lines = new Array<string>(emblem.length);
      for (let i = 0; i < emblem.length; i++) {
        lines[i] = fitTextNoColor(`${emblem[i]!}${gap}${rightRows[i] ?? ""}`, safeWidth, noColor, { ellipsis: "…" });
      }
    }

    this.cached = {
      width: safeWidth,
      modelId,
      thinking,
      branch,
      thinkingKey,
      expandKey,
      noColor,
      colorMode,
      appearance,
      themeToken,
      liveThemeKey,
      lines,
    };
    return lines.slice();
  }

  invalidate(): void {
    this.cached = undefined;
  }
}
