import type { CustomEntry, EntryRenderOptions, ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Box, Container, Text } from "@earendil-works/pi-tui";
import type { InlineSkillsSkin } from "../../../shared/ui/skill-mentions.js";
import type { SkillCatalog } from "./catalog.js";
import { hasMentionSigil, wrapMentionsAsInlineCode } from "./grammar.js";
import {
  ACTIVATION_ENTRY_TYPE,
  formatBytes,
  type ActivationEntryV1,
  type ActivationSkillSnapshot,
  type InlineSkillsRuntimeBridge,
} from "./runtime.js";

function formatExpandHint(options: EntryRenderOptions): string {
  const key = options.keyText ? options.keyText("app.tools.expand").trim() : "ctrl+o";
  if (!key) return "";
  return `(${key} to ${options.expanded ? "collapse" : "expand"})`;
}

function formatSkillStatus(skill: ActivationSkillSnapshot, theme: Theme): string {
  if (skill.status === "unreadable") return theme.fg("error", "✗ unreadable");
  if (skill.status === "omitted") return theme.fg("warning", `⚠ ${formatBytes(skill.bytes)}`);
  return theme.fg("dim", formatBytes(skill.bytes));
}

export function registerInlineSkillsTranscript(
  pi: ExtensionAPI,
  catalog: SkillCatalog,
  getSkin: (themeName: string | undefined) => InlineSkillsSkin | undefined,
  runtime: InlineSkillsRuntimeBridge,
): void {
  pi.registerEntryRenderer<ActivationEntryV1>(ACTIVATION_ENTRY_TYPE, (entry: CustomEntry<ActivationEntryV1>, options, theme) => {
    const data = entry.data;
    if (!data || data.v !== 1 || !Array.isArray(data.skills) || data.skills.length === 0) return undefined;
    if (!runtime.hasMatchingUserMessage(entry.id, data)) return undefined;

    const skin = getSkin(theme.name);
    const cardStyle = skin?.card ?? "native";
    const names = data.skills.map((s) => s.name);
    const expandHintText = formatExpandHint(options);
    const expandSuffix = expandHintText ? theme.fg("dim", ` ${expandHintText}`) : "";
    const expandWideSuffix = expandHintText ? `  ${theme.fg("dim", expandHintText)}` : "";
    const totalBytes = data.skills.reduce((sum, s) => sum + s.bytes, 0);

    if (cardStyle === "native") {
      const container = new Container();
      const label = names.length === 1 ? "[skill]" : "[skills]";
      const box = new Box(1, 0, (t) => theme.bg("customMessageBg", t));
      if (!options.expanded) {
        const line =
          `${theme.fg("customMessageLabel", theme.bold(label))} ` +
          `${theme.fg("customMessageText", names.join(", "))}${expandSuffix}`;
        box.addChild(new Text(line, 0, 0));
      } else {
        box.addChild(
          new Text(
            `${theme.fg("customMessageLabel", theme.bold(label))} ${theme.fg("customMessageText", names.join(", "))}${expandSuffix}`,
            0,
            0,
          ),
        );
        for (const s of data.skills) {
          const manual = s.manualOnly ? theme.fg("dim", " · manual") : "";
          box.addChild(
            new Text(
              `  ${theme.fg("mdCode", `$${s.name}`)}  ${theme.fg("muted", s.location)} · ${formatSkillStatus(s, theme)}${manual}`,
              0,
              0,
            ),
          );
        }
      }
      container.addChild(box);
      return container;
    }

    if (cardStyle === "codex") {
      const box = new Box(1, 0);
      const countText = `Loaded ${names.length} skill${names.length > 1 ? "s" : ""}`;
      if (!options.expanded) {
        const summary =
          `${theme.fg("accent", "•")} ${theme.bold(theme.fg("text", countText))}  ` +
          `${theme.fg("mdCode", names.join(" · "))}${expandWideSuffix}`;
        box.addChild(new Text(summary, 0, 0));
      } else {
        box.addChild(
          new Text(
            `${theme.fg("accent", "•")} ${theme.bold(theme.fg("text", countText))}${expandSuffix}`,
            0,
            0,
          ),
        );
        data.skills.forEach((s, idx) => {
          const branch = idx === 0 ? "  └ " : "    ";
          const manual = s.manualOnly ? theme.fg("dim", " · manual") : "";
          box.addChild(
            new Text(
              `${theme.fg("dim", branch)}${theme.fg("mdCode", `$${s.name}`)}  ${theme.fg("muted", s.location)} · ${formatSkillStatus(s, theme)}${manual}`,
              0,
              0,
            ),
          );
        });
      }
      return box;
    }

    // Claude skin
    const box = new Box(1, 0);
    const countText = `Loaded ${names.length} skill${names.length > 1 ? "s" : ""}`;
    box.addChild(
      new Text(
        `${theme.fg("accent", "⏺")} ${theme.bold(theme.fg("text", "Skill"))}${theme.fg("dim", "(")}${theme.fg("mdCode", names.join(", "))}${theme.fg("dim", ")")}`,
        0,
        0,
      ),
    );
    if (!options.expanded) {
      box.addChild(
        new Text(
          `  ${theme.fg("dim", "⎿")}  ${theme.fg("muted", `${countText} · ${formatBytes(totalBytes)}`)}${expandWideSuffix}`,
          0,
          0,
        ),
      );
    } else {
      for (const s of data.skills) {
        const manual = s.manualOnly ? theme.fg("dim", " · manual") : "";
        box.addChild(
          new Text(
            `  ${theme.fg("dim", "⎿")}  ${theme.fg("mdCode", `$${s.name}`)} ${theme.fg("muted", s.location)} · ${formatSkillStatus(s, theme)}${manual}`,
            0,
            0,
          ),
        );
      }
    }
    return box;
  });

  pi.registerMarkdownTransformer(
    (markdown, context) => {
      if (!hasMentionSigil(markdown)) return markdown;
      const effectiveCatalog = context.messageId
        ? runtime.getPersistedCatalogForMessageId(context.messageId)
        : catalog.snapshot();
      if (!effectiveCatalog || effectiveCatalog.size === 0) return markdown;
      return wrapMentionsAsInlineCode(markdown, effectiveCatalog);
    },
    { messageTypes: ["user"] },
  );
}
