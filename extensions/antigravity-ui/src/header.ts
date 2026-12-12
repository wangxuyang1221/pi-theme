import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type Component } from "@earendil-works/pi-tui";
import { bindingText } from "../../../shared/ui/keybinding-hints.js";
import { formatHomePath, middleEllipsis, normalizeWidth } from "../../../shared/ui/layout.js";
import type { HeaderOptions } from "../../../shared/ui/ui-options.js";
import { EMBLEM_WIDTH, renderEmblemLines } from "./emblem.js";
import { joinFittingHints } from "./hints.js";
import { agPaint, colorModeOf, fitText, isNoColor, thinkingTokenOf } from "./palette.js";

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

function headerThemeKey(theme: Theme): string {
  const noColor = isNoColor();
  const mode = colorModeOf(theme);
  if (noColor) return `${mode}\0nc`;
  const parts: string[] = [mode, theme.appearance ?? "dark"];
  for (const token of HEADER_TOKENS) parts.push(theme.fg(token, "x"));
  parts.push(theme.bold("x"));
  return parts.join("\0");
}

type HeaderInputs = readonly [
  width: number,
  theme: Theme,
  themeKey: string,
  modelId: string,
  thinking: string,
  branch: string | null,
  thinkingKey: string,
  expandKey: string,
];

/**
 * Antigravity CLI borderless 5-line prism cockpit header (wide >= 80, medium 60-79,
 * narrow 28-59, tiny < 28). Emits no outer blank lines because Pi wraps headerContainer
 * with top and bottom Spacer(1).
 */
export class AntigravityHeader implements Component {
  private cached?: { inputs: HeaderInputs; lines: string[] };

  constructor(private readonly options: HeaderOptions) {}

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];

    const theme = this.options.getTheme();
    const keybindings = this.options.getKeybindings?.();
    const modelId = this.options.getModelId() ?? "No model";
    const thinking = this.options.getThinkingLevel();
    const branch = this.options.getBranch?.() ?? null;
    const thinkingKey = bindingText(keybindings, "app.thinking.cycle");
    const expandKey = bindingText(keybindings, "app.tools.expand");

    const inputs: HeaderInputs = [
      safeWidth,
      theme,
      headerThemeKey(theme),
      modelId,
      thinking,
      branch,
      thinkingKey,
      expandKey,
    ];
    if (this.cached && this.cached.inputs.every((value, idx) => Object.is(value, inputs[idx]))) {
      return this.cached.lines.slice();
    }

    const paint = agPaint(theme);
    const homePath = formatHomePath(this.options.cwd, this.options.home);
    const version = this.options.version;
    let lines: string[];

    if (safeWidth < 28) {
      lines = [
        fitText(
          `${paint.bold(paint.fg("accent", "▴"))} ${paint.bold(paint.fg("borderAccent", "Pi"))} ${paint.fg("dim", `v${version}`)}`,
          safeWidth,
          { ellipsis: "…" },
        ),
      ];
    } else if (safeWidth < 60) {
      const title = `${paint.bold(paint.fg("accent", "▴"))} ${paint.bold(paint.fg("borderAccent", "Pi"))} ${paint.fg("dim", `v${version} · antigravity-ui`)}`;
      const branchPart = branch ? ` ${paint.fg("mdCode", `⎇ ${branch}`)}` : "";
      const prefix = `${paint.fg("text", modelId)}${paint.fg("dim", " · ")}`;
      const pathRoom = Math.max(8, safeWidth - visibleWidth(prefix) - visibleWidth(branchPart));
      const meta = `${prefix}${paint.fg("muted", middleEllipsis(homePath, pathRoom))}${branchPart}`;
      lines = [
        fitText(title, safeWidth, { ellipsis: "…" }),
        fitText(meta, safeWidth, { ellipsis: "…" }),
      ];
    } else {
      const wide = safeWidth >= 80;
      const gap = wide ? "   " : "  ";
      const rightWidth = Math.max(10, safeWidth - EMBLEM_WIDTH - gap.length);
      const emblem = renderEmblemLines(paint.colorMode, paint.noColor);
      const thinkingColor = thinking === "off" ? "dim" : thinkingTokenOf(thinking);
      const branchSuffix = branch ? `  ${paint.fg("mdCode", `⎇ ${branch}`)}` : "";

      let rightRows: string[];
      if (wide) {
        const label = (name: string) => paint.fg("dim", name.padEnd(9));
        const cwdRoom = Math.max(10, rightWidth - 9 - visibleWidth(branchSuffix));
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
          `${label("model")}${paint.fg("text", modelId)}${paint.fg("dim", " · thinking ")}${paint.fg(thinkingColor, thinking)}`,
          `${label("cwd")}${paint.fg("muted", middleEllipsis(homePath, cwdRoom))}${branchSuffix}`,
          hints,
        ];
      } else {
        const compactBranch = branch ? ` ${paint.fg("mdCode", `⎇ ${branch}`)}` : "";
        const cwdRoom = Math.max(10, rightWidth - visibleWidth(compactBranch));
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

      lines = emblem.map((emblemLine, i) => fitText(`${emblemLine}${gap}${rightRows[i] ?? ""}`, safeWidth, { ellipsis: "…" }));
    }

    this.cached = { inputs, lines };
    return lines.slice();
  }

  invalidate(): void {
    this.cached = undefined;
  }
}
