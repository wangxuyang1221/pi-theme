import type { ExtensionAPI, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import {
  activateDeferredProfile,
  type ActivatedDeferredProfile,
  type DeferredProfileOptions,
} from "../../../shared/ui/profile-deferred.js";
import { formatCodexMarkdown } from "./markdown.js";
import { codexToolPresentation, createCodexNestedExtraRenderers } from "./remote-tools.js";
import { codexTools, registerCodexGenericToolRenderers } from "./tools.js";

export function activateCodexDeferred(
  pi: ExtensionAPI,
  options: DeferredProfileOptions,
  getCurrentKeybindings: () => KeybindingsManager | undefined,
): ActivatedDeferredProfile {
  return activateDeferredProfile(
    pi,
    {
      tools: codexTools,
      toolPresentation: codexToolPresentation,
      createNestedExtraRenderers: createCodexNestedExtraRenderers,
      registerToolRenderers: registerCodexGenericToolRenderers,
      transformMarkdown: formatCodexMarkdown,
    },
    options,
    getCurrentKeybindings,
  );
}
