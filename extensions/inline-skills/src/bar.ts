import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type Component } from "@earendil-works/pi-tui";
import type { ComposerStyle, InlineSkillsSkin, MentionSpan } from "../../../shared/ui/skill-mentions.js";

export function createActiveSkillsBarComponent(options: {
  ctx: ExtensionContext;
  theme: Theme;
  getStyle: () => ComposerStyle;
  findMentions: (text: string) => readonly MentionSpan[];
  getSkin: (themeName: string | undefined) => InlineSkillsSkin | undefined;
}): Component {
  let lastText: string | undefined;
  let lastUnique: readonly MentionSpan[] = [];

  return {
    render(width: number): string[] {
      const style = options.getStyle();
      if (!style.showBar || width < 24) return [];

      const text = options.ctx.ui.getEditorText();
      if (text !== lastText) {
        lastText = text;
        const mentions = options.findMentions(text);
        if (mentions.length === 0) {
          lastUnique = [];
        } else {
          const unique: MentionSpan[] = [];
          const seen = new Set<string>();
          for (const m of mentions) {
            if (!seen.has(m.name)) {
              seen.add(m.name);
              unique.push(m);
            }
          }
          lastUnique = unique;
        }
      }
      if (lastUnique.length === 0) return [];
      const unique = lastUnique;

      const theme = options.theme;
      const skin = options.getSkin(theme.name);
      if (skin?.renderBar) {
        return skin.renderBar({ theme, width, mentions: unique });
      }
      const prefixGlyph = skin?.barPrefix ?? "skills:";

      if (width < 48) {
        const count = `${unique.length} skill${unique.length > 1 ? "s" : ""}`;
        const compact = skin
          ? `  ${theme.fg("dim", prefixGlyph)} ${theme.fg("mdCode", count)}`
          : `  ${theme.fg("customMessageLabel", count)}`;
        return [truncateToWidth(compact, width, "…")];
      }

      const sep = skin?.card === "codex" ? theme.fg("dim", " · ") : theme.fg("dim", ", ");
      const namesText = unique
        .map((m) => theme.fg("mdCode", m.name) + (m.manualOnly ? theme.fg("dim", " (manual)") : ""))
        .join(sep);
      const lead = skin
        ? `  ${theme.fg("dim", `${prefixGlyph} will load`)}  `
        : `  ${theme.fg("customMessageLabel", "skills:")} `;
      return [truncateToWidth(`${lead}${namesText}`, width, "…")];
    },
    invalidate() {
      lastText = undefined;
      lastUnique = [];
    },
  };
}
