import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  INLINE_SKILLS_ANNOUNCE,
  INLINE_SKILLS_PROBE,
  type ComposerStyle,
  type InlineSkillsHandle,
  type InlineSkillsPaintMode,
  type InlineSkillsProbePayload,
  type InlineSkillsSkin,
} from "../../../shared/ui/skill-mentions.js";
import { createActiveSkillsBarComponent } from "./bar.js";
import { SkillCatalog } from "./catalog.js";
import { findMentions, hasMentionSigil } from "./grammar.js";
import { createAutocompleteController } from "./provider.js";
import { registerInlineSkillsRuntime } from "./runtime.js";
import { StockInlineSkillsEditor } from "./stock-editor.js";
import { registerInlineSkillsTranscript } from "./transcript.js";

const EXTENSION_VERSION = "0.1.0";

export default function inlineSkillsExtension(pi: ExtensionAPI): void {
  // Synchronous owner election on the host-managed event bus so duplicate installs stay silent.
  const probePayload: InlineSkillsProbePayload = { protocol: 1 };
  pi.events.emit(INLINE_SKILLS_PROBE, probePayload);
  if (probePayload.handle) {
    let warned = false;
    pi.on("session_start", (_event, ctx) => {
      if (!warned && ctx.hasUI) {
        warned = true;
        ctx.ui.notify(
          `Duplicate inline-skills extension detected (active v${probePayload.handle!.version}); second instance staying idle.`,
          "warning",
        );
      }
    });
    return;
  }

  let style: ComposerStyle = {
    paint: "fg",
    cjkAutoTrigger: true,
    showBar: true,
  };
  const styleListeners = new Set<() => void>();
  const skins = new Map<string, InlineSkillsSkin>();
  let activeTui: { requestRender(): void } | undefined;
  let getActiveThemeName: (() => string | undefined) | undefined;
  let unsubscribeStockStyle: (() => void) | undefined;

  const catalog = new SkillCatalog(() => pi.getCommands());
  const autocomplete = createAutocompleteController(catalog);

  const notifyStyleChanged = (): void => {
    for (const listener of styleListeners) listener();
    activeTui?.requestRender();
  };

  const getSkin = (themeName: string | undefined): InlineSkillsSkin | undefined =>
    themeName ? skins.get(themeName) : undefined;

  const runtime = registerInlineSkillsRuntime(pi, catalog, {
    onSkillActivated: (name) => autocomplete.recordRecentUse(name),
    onUserMessageStarted: () => autocomplete.clearEscapeSuppression(),
  });
  const formatUserMarkdown = registerInlineSkillsTranscript(pi, catalog, getSkin, runtime, () => getActiveThemeName?.());

  const handle: InlineSkillsHandle = {
    protocol: 1,
    version: EXTENSION_VERSION,
    // Skip the catalog snapshot (per-skill statSync) for drafts that cannot hold a mention.
    findMentions: (text: string) => (hasMentionSigil(text) ? findMentions(text, catalog.snapshot()) : []),
    isCjkTriggerContext: (lines, cursorLine, cursorCol) =>
      autocomplete.shouldSupplementTrigger(lines, cursorLine, cursorCol, style.cjkAutoTrigger),
    notifyAutocompleteEscape: (lines, cursorLine, cursorCol) => autocomplete.notifyEscape(lines, cursorLine, cursorCol),
    getStyle: () => ({ ...style }),
    onStyleChange: (listener) => {
      styleListeners.add(listener);
      return () => styleListeners.delete(listener);
    },
    registerSkin: (skin) => {
      skins.set(skin.themeName, skin);
      return () => {
        if (skins.get(skin.themeName) === skin) skins.delete(skin.themeName);
      };
    },
    formatUserMarkdown,
  };

  pi.events.on(INLINE_SKILLS_PROBE, (payload) => {
    const probe = payload as InlineSkillsProbePayload | undefined;
    if (probe && !probe.handle) {
      probe.handle = handle;
    }
  });

  pi.on("resources_discover", () => {
    catalog.invalidate();
  });

  pi.on("session_tree", (_event, ctx) => {
    runtime.setActiveContext(ctx);
  });

  pi.on("session_shutdown", () => {
    unsubscribeStockStyle?.();
    unsubscribeStockStyle = undefined;
    activeTui = undefined;
    getActiveThemeName = undefined;
    runtime.setActiveContext(undefined);
    autocomplete.clearEscapeSuppression();
  });

  pi.on("session_start", (_event, ctx) => {
    catalog.invalidate();
    runtime.setActiveContext(ctx);
    autocomplete.clearEscapeSuppression();
    pi.events.emit(INLINE_SKILLS_ANNOUNCE, handle);
    if (ctx.mode !== "tui") return;
    getActiveThemeName = () => ctx.ui.theme.name;

    ctx.ui.addAutocompleteProvider((current) => autocomplete.wrap(current));

    // Only occupy the editor slot on stock Pi; never overwrite a theme or third-party editor.
    if (!ctx.ui.getEditorComponent()) {
      ctx.ui.setEditorComponent((tui, editorTheme, keybindings) => {
        activeTui = tui;
        const editor = new StockInlineSkillsEditor(tui, editorTheme, keybindings, () => ctx.ui.theme, handle);
        unsubscribeStockStyle?.();
        unsubscribeStockStyle = handle.onStyleChange(() => {
          editor.invalidate();
          tui.requestRender();
        });
        return editor;
      });
    }

    ctx.ui.setWidget(
      "inline-skills",
      (tui, theme) => {
        activeTui = tui;
        return createActiveSkillsBarComponent({
          ctx,
          theme,
          getStyle: () => style,
          findMentions: (text) => handle.findMentions(text),
          getSkin,
        });
      },
      { placement: "belowEditor" },
    );
  });

  pi.registerCommand("inline-skills", {
    description: "Inspect or configure inline $skill mentions (style fg|chip|none, bar on|off, cjk on|off, status)",
    handler: async (args, ctx) => {
      const [sub, val] = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (sub === "style" && (val === "fg" || val === "chip" || val === "none")) {
        style = { ...style, paint: val as InlineSkillsPaintMode };
        notifyStyleChanged();
        ctx.ui.notify(`inline-skills style set to ${val}`, "info");
        return;
      }
      if (sub === "bar" && (val === "on" || val === "off")) {
        style = { ...style, showBar: val === "on" };
        notifyStyleChanged();
        ctx.ui.notify(`inline-skills bar ${val}`, "info");
        return;
      }
      if (sub === "cjk" && (val === "on" || val === "off")) {
        style = { ...style, cjkAutoTrigger: val === "on" };
        notifyStyleChanged();
        ctx.ui.notify(`inline-skills cjkAutoTrigger ${val}`, "info");
        return;
      }
      const skills = [...catalog.snapshot().keys()];
      ctx.ui.notify(
        `inline-skills v${EXTENSION_VERSION} | style=${style.paint} bar=${style.showBar} cjk=${style.cjkAutoTrigger} | skills=${skills.length}`,
        "info",
      );
    },
  });
}
