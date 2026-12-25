import type { ExtensionAPI, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
  activateDeferredProfile,
  type ActivatedDeferredProfile,
  type DeferredProfileOptions,
} from "../../../shared/ui/profile-deferred.js";
import { createAntigravityNestedExtraRenderers, registerAntigravityToolRenderers } from "./discovery-tools.js";
import { createAntigravityMarkdownTransformer } from "./markdown.js";
import { antigravityToolPresentation } from "./remote-tools.js";
import { antigravityTools } from "./tools.js";

export function activateAntigravityDeferred(
  pi: ExtensionAPI,
  options: DeferredProfileOptions,
  getCurrentKeybindings: () => KeybindingsManager | undefined,
  getActiveTheme: () => Theme | undefined,
  getSessionCwd: () => string | undefined,
): ActivatedDeferredProfile {
  return activateDeferredProfile(
    pi,
    {
      tools: antigravityTools,
      toolPresentation: antigravityToolPresentation,
      createNestedExtraRenderers: createAntigravityNestedExtraRenderers,
      registerToolRenderers: registerAntigravityToolRenderers,
      transformMarkdown: createAntigravityMarkdownTransformer(
        getActiveTheme,
        () => ({
          cwd: getSessionCwd(),
          showLinkUrls: Boolean(pi.getSettings?.().markdown?.showLinkUrls),
        }),
      ),
    },
    options,
    getCurrentKeybindings,
  );
}
