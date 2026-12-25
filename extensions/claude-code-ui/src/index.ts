import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerProfile, type UiOptions } from "../../../shared/ui/profile.js";
import { ClaudeEditor, ClaudeFooter, ClaudeHeader } from "./components.js";
import { loadDeferred } from "./deferred-entry.js";
import { Working, workingFrameKey } from "./working.js";

export const CLAUDE_THEME_NAME = "claude-code";
export type { UiOptions as ClaudeUiOptions };

export default function claudeUiExtension(pi: ExtensionAPI, options: UiOptions = {}): void {
  registerProfile(pi, {
    themeName: CLAUDE_THEME_NAME,
    Header: ClaudeHeader,
    Editor: ClaudeEditor,
    Footer: ClaudeFooter,
    working: { widgetKey: "claude-code-ui-working", Working, frameKey: workingFrameKey },
    activateDeferred: (api, deferredOptions, getCurrentKeybindings) =>
      loadDeferred().activateClaudeDeferred(api, deferredOptions, getCurrentKeybindings),
    hiddenThinkingLabel: toggleKey => (toggleKey ? `∴ Thinking… (${toggleKey} to expand)` : "∴ Thinking…"),
    inlineSkillsSkin: {
      themeName: CLAUDE_THEME_NAME,
      mentionFg: "mdCode",
      chipBg: "selectedBg",
      barPrefix: "⎿",
      card: "claude",
    },
  }, options);
}
