import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerProfile, type UiOptions } from "../../../shared/ui/profile.js";
import { CodexEditor, CodexFooter, CodexHeader } from "./components.js";
import { codexTools, registerCodexGenericToolRenderers } from "./tools.js";
import { codexToolPresentation, createCodexNestedExtraRenderers } from "./remote-tools.js";
import { CODEX_WORKING_FRAME_MS, Working, workingFrameKey } from "./working.js";
import { formatCodexMarkdown } from "./markdown.js";
import { composerSurfaceBgAnsi } from "./codex-palette.js";

export const CODEX_THEME_NAME = "codex-pi";
export type { UiOptions as CodexUiOptions };

export default function codexUiExtension(pi: ExtensionAPI, options: UiOptions = {}): void {
  registerProfile(pi, {
    themeName: CODEX_THEME_NAME,
    Header: CodexHeader,
    Editor: CodexEditor,
    Footer: CodexFooter,
    tools: codexTools,
    toolPresentation: codexToolPresentation,
    createNestedExtraRenderers: createCodexNestedExtraRenderers,
    working: {
      widgetKey: "codex-ui-working",
      Working,
      frameKey: workingFrameKey,
      frameMs: CODEX_WORKING_FRAME_MS,
    },
    registerToolRenderers: registerCodexGenericToolRenderers,
    transformMarkdown: formatCodexMarkdown,
    hiddenThinkingLabel: () => "",
    inlineSkillsSkin: {
      themeName: CODEX_THEME_NAME,
      mentionFg: "mdCode",
      chipBg: "selectedBg",
      restoreBg: composerSurfaceBgAnsi,
      barPrefix: "◆",
      card: "codex",
    },
  }, options);
}
