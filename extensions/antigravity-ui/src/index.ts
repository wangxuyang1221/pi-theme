import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { registerProfile, type UiOptions } from "../../../shared/ui/profile.js";
import { loadDeferred } from "./deferred-entry.js";
import { AntigravityEditor } from "./editor.js";
import { AntigravityFooter } from "./footer.js";
import { AntigravityHeader } from "./header.js";
import {
  formatAntigravitySentUserMention,
  renderAntigravityActiveSkillsBar,
  renderAntigravityTranscriptCard,
  resolveAntigravityActiveTriggerPaint,
  resolveAntigravityMentionSpans,
} from "./skill-ui.js";
import { Working, workingFrameKey } from "./working.js";

export const ANTIGRAVITY_THEME_NAME = "antigravity-pi";
export type { UiOptions as AntigravityUiOptions };

export default function antigravityUiExtension(pi: ExtensionAPI, options: UiOptions = {}): void {
  let getActiveTheme: (() => Theme | undefined) | undefined;
  let getSessionCwd: (() => string | undefined) | undefined;
  pi.on("session_start", (_event, ctx) => {
    getActiveTheme = ctx.mode === "tui" ? () => ctx.ui.theme : undefined;
    getSessionCwd = ctx.mode === "tui" ? () => ctx.sessionManager?.getCwd?.() ?? ctx.cwd : undefined;
  });
  pi.on("session_shutdown", () => {
    getActiveTheme = undefined;
    getSessionCwd = undefined;
  });

  registerProfile(pi, {
    themeName: ANTIGRAVITY_THEME_NAME,
    Header: AntigravityHeader,
    Editor: AntigravityEditor,
    Footer: AntigravityFooter,
    working: {
      widgetKey: "antigravity-ui-working",
      Working,
      frameKey: workingFrameKey,
    },
    activateDeferred: (api, deferredOptions, getCurrentKeybindings) =>
      loadDeferred().activateAntigravityDeferred(
        api,
        deferredOptions,
        getCurrentKeybindings,
        () => getActiveTheme?.(),
        () => getSessionCwd?.(),
      ),
    hiddenThinkingLabel: (key) => (key ? `✧ Thinking · ${key} to show` : "✧ Thinking"),
    inlineSkillsSkin: {
      themeName: ANTIGRAVITY_THEME_NAME,
      mentionFg: "mdCode",
      chipBg: "selectedBg",
      barPrefix: "▸",
      card: "codex",
      resolveMentionSpans: resolveAntigravityMentionSpans,
      resolveActiveTriggerPaint: resolveAntigravityActiveTriggerPaint,
      formatUserMention: (mention) => formatAntigravitySentUserMention(mention, getActiveTheme?.()),
      renderBar: renderAntigravityActiveSkillsBar,
      renderTranscriptCard: renderAntigravityTranscriptCard,
    },
  }, options);
}
