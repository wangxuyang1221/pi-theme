import type { ExtensionAPI, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import {
  activateDeferredProfile,
  type ActivatedDeferredProfile,
  type DeferredProfileOptions,
} from "../../../shared/ui/profile-deferred.js";
import { registerClaudeGenericToolRenderer } from "./claude-tools.js";
import { formatMarkdown } from "./markdown.js";
import { claudeToolPresentation, createClaudeNestedExtraRenderers } from "./remote-tools.js";
import { claudeTools } from "./tools.js";

export function activateClaudeDeferred(
  pi: ExtensionAPI,
  options: DeferredProfileOptions,
  getCurrentKeybindings: () => KeybindingsManager | undefined,
): ActivatedDeferredProfile {
  return activateDeferredProfile(
    pi,
    {
      tools: claudeTools,
      toolPresentation: claudeToolPresentation,
      createNestedExtraRenderers: createClaudeNestedExtraRenderers,
      registerToolRenderers: registerClaudeGenericToolRenderer,
      transformMarkdown: formatMarkdown,
    },
    options,
    getCurrentKeybindings,
  );
}
