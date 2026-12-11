import {
  sessionEntryToContextMessages,
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { matchesKey, type Component } from "@earendil-works/pi-tui";
import { CodemodeStore, type CodemodeRow } from "./codemode-model.js";
import { CodemodePresentation } from "./codemode-presentation.js";
import { callLabel, renderInspector, type CodemodeTreeSection, type InspectorState } from "./codemode-view.js";
import { record } from "./codemode-data.js";
import { hostKeybindingHints, resolveKeyHint, resolveKeyText, type HostKeybindingHints } from "./keybinding-hints.js";
import { fitToWidth, measureVisibleWidth, normalizeOutputPad, padOutputLines, resolveOutputPad } from "./layout.js";
import {
  createToolPaint,
  type NestedExtraRenderer,
  type ToolPresentationSkin,
} from "./mcp-tool-preview.js";
import type { GroupLayout } from "./native-tools.js";
import { getHighlightGrammarEpoch, matchesThemeMemoToken } from "./syntax-palette.js";
import { getThemeMemoToken } from "./theme-fingerprint.js";
import { isNoColor, paintOverlayBackground } from "./tool-preview-lines.js";

const ASCII_ELLIPSIS_OPTIONS = { ellipsis: "..." } as const;

type RenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
interface RowView extends Component {
  row: CodemodeRow;
  generation: number;
  theme: Theme;
  expanded: boolean;
  cwd: string;
  outputPad: number;
  context: RenderContext;
  hints: HostKeybindingHints;
  section: CodemodeTreeSection;
}
interface RowState {
  codemodeView?: RowView;
  codemodeResultView?: RowView;
  hasResultSlot?: boolean;
  liveBound?: boolean;
  mountedSettled?: boolean;
}

export interface CodemodeServices {
  layout: GroupLayout;
  nativeRenderers: ReadonlyMap<string, ToolRenderers>;
  skin?: ToolPresentationSkin;
  nestedExtraRenderers?: ReadonlyMap<string, NestedExtraRenderer>;
  getKeybindings?: () => Pick<KeybindingsManager, "getKeys"> | undefined;
  readContextMessages?: (event: unknown, ctx: ExtensionContext) => Iterable<unknown>;
}

/** Build an isolated ephemeral pending row without mutating the persistent branch store. */
function buildEphemeralPendingRow(toolCallId: string, args: unknown): CodemodeRow {
  const ephemeral = new CodemodeStore({ rows: 1, calls: 1 });
  return ephemeral.ensure(toolCallId, record(args)?.code);
}

/** Build an isolated one-shot preview row without mutating the persistent branch store. */
function buildEphemeralRow(
  toolCallId: string,
  args: unknown,
  result: unknown,
  isError: boolean,
  durationMs: number | undefined,
): CodemodeRow {
  const ephemeral = new CodemodeStore({ rows: 1, calls: 256 });
  const row = ephemeral.ensure(toolCallId, record(args)?.code);
  row.restored = true;
  ephemeral.finish(row, result, isError, durationMs, 3);
  return row;
}

/** Display-only integration. Never registers, wraps or executes a tool. */
export function registerCodemodeUi(pi: ExtensionAPI, services: CodemodeServices): void {
  // Older hosts keep their own renderer. Test/SDK hosts may omit renderer registration too.
  if (typeof pi.registerToolRenderer !== "function") return;
  const store = new CodemodeStore();
  const presentation = new CodemodePresentation(
    store,
    services.nativeRenderers,
    services.layout,
    services.skin,
    services.nestedExtraRenderers,
  );
  const invalidators = new Map<string, () => void>();
  store.listeners.add((row) => {
    if (row) {
      invalidators.get(row.id)?.();
      if (row.evicted) invalidators.delete(row.id);
    } else {
      for (const invalidate of invalidators.values()) invalidate();
    }
  });
  const rebuild = (event: unknown, ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    presentation.clear();
    if (services.readContextMessages) {
      store.rebuild(services.readContextMessages(event, ctx));
    } else {
      function* messages() {
        for (const entry of ctx.sessionManager.buildContextEntries()) {
          yield* sessionEntryToContextMessages(entry);
        }
      }
      store.rebuild(messages());
    }
    invalidators.clear();
  };
  pi.on("session_start", rebuild);
  pi.on("session_tree", rebuild);
  pi.on("session_compact", rebuild);
  pi.on("session_shutdown", () => {
    store.clear();
    presentation.clear();
    invalidators.clear();
  });
  pi.on("tool_execution_start", (value, ctx) => { if (ctx.mode === "tui") store.event(value); });
  pi.on("tool_execution_update", (value, ctx) => { if (ctx.mode === "tui") store.event(value); });
  pi.on("tool_execution_end", (value, ctx) => { if (ctx.mode === "tui") store.event(value); });
  pi.on("message_end", (event, ctx) => { if (ctx.mode === "tui") store.message(event.message); });

  const createRowView = (
    row: CodemodeRow,
    context: RenderContext,
    theme: Theme,
    section: CodemodeTreeSection,
    useLiveStore: boolean,
    resolveSection?: (liveRow: CodemodeRow | undefined) => CodemodeTreeSection,
  ): RowView => {
    let hintContext = context;
    let hintKeys = services.getKeybindings?.();
    let cachedExpandKey: string | undefined;
    let cachedExpandHint = "";
    // Steady frames reuse the padded array while the cached tree, width and pad are unchanged.
    let paddedSource: readonly string[] | undefined;
    let paddedWidth = 0;
    let paddedPad = 0;
    let lastRawOutputPad = -1;
    let padded: string[] = [];
    let lastPresentationGen = -1;
    let lastRow: CodemodeRow | undefined;
    let lastLiveRow: CodemodeRow | undefined;
    let lastRowRevision = -1;
    let lastRowGeneration = -1;
    let lastResultsRevision = -1;
    let lastSection: CodemodeTreeSection | undefined;
    let lastExpanded = false;
    let lastCwd = "";
    let lastHints: HostKeybindingHints | undefined;
    let lastTheme: Theme | undefined;
    let lastThemeToken: object | undefined;
    let lastAppearance: string | undefined;
    let lastNoColor = false;
    let lastGrammarFull = false;
    return {
      row,
      generation: store.generation,
      theme,
      expanded: context.expanded,
      cwd: context.cwd,
      outputPad: normalizeOutputPad(context.outputPad),
      context,
      hints: hostKeybindingHints(context as RenderContext & Partial<HostKeybindingHints>, hintKeys),
      section,
      invalidate() {
        paddedSource = undefined;
        lastRow = undefined;
        lastLiveRow = undefined;
        cachedExpandKey = undefined;
      },
      render(width) {
        const keys = services.getKeybindings?.();
        if (hintContext !== this.context || hintKeys !== keys) {
          hintContext = this.context;
          hintKeys = keys;
          this.hints = hostKeybindingHints(hintContext as RenderContext & Partial<HostKeybindingHints>, hintKeys);
          cachedExpandKey = undefined;
        }
        const liveRow = !useLiveStore
          ? undefined
          : lastLiveRow !== undefined
              && lastLiveRow === this.row
              && !lastLiveRow.evicted
              && lastLiveRow.generation === store.generation
            ? lastLiveRow
            : store.get(this.row.id);
        const current = liveRow ?? this.row;
        const effectiveSection = resolveSection ? resolveSection(liveRow) : this.section;
        const resultsRevision = this.expanded || current.failures.size > 0 ? current.resultsRevision : 0;

        if (
          paddedSource !== undefined
          && width === paddedWidth
          && this.outputPad === lastRawOutputPad
          && presentation.cacheGeneration === lastPresentationGen
          && current === lastRow
          && current.revision === lastRowRevision
          && current.generation === lastRowGeneration
          && resultsRevision === lastResultsRevision
          && effectiveSection === lastSection
          && this.expanded === lastExpanded
          && this.cwd === lastCwd
          && this.hints === lastHints
          && matchesThemeMemoToken(this.theme, lastTheme, lastThemeToken)
          && isNoColor() === lastNoColor
          && (!this.expanded || (getHighlightGrammarEpoch(this.theme) === "full") === lastGrammarFull)
        ) {
          return padded;
        }

        const pad = width === paddedWidth && this.outputPad === lastRawOutputPad
          ? paddedPad
          : resolveOutputPad(width, this.outputPad);
        const themeToken = getThemeMemoToken(this.theme);
        const noColor = isNoColor();
        const appearance = themeToken ? (this.theme.appearance ?? "") : undefined;
        const grammarFull = themeToken && this.expanded ? getHighlightGrammarEpoch(this.theme) === "full" : false;

        if (
          paddedSource !== undefined
          && themeToken !== undefined
          && themeToken === lastThemeToken
          && appearance === lastAppearance
          && noColor === lastNoColor
          && grammarFull === lastGrammarFull
          && presentation.cacheGeneration === lastPresentationGen
          && current === lastRow
          && current.revision === lastRowRevision
          && current.generation === lastRowGeneration
          && resultsRevision === lastResultsRevision
          && effectiveSection === lastSection
          && width === paddedWidth
          && pad === paddedPad
          && this.expanded === lastExpanded
          && this.cwd === lastCwd
          && this.hints === lastHints
        ) {
          lastTheme = this.theme;
          return padded;
        }

        if (cachedExpandKey === undefined) {
          cachedExpandKey = resolveKeyText(hintContext as RenderContext & Partial<HostKeybindingHints>, hintKeys, "app.tools.expand");
          cachedExpandHint = cachedExpandKey
            ? resolveKeyHint(hintContext as RenderContext & Partial<HostKeybindingHints>, hintKeys, "app.tools.expand", "to expand")
            : "";
        }
        const tree = presentation.tree(
          current,
          this.theme,
          width - pad * 2,
          this.expanded,
          this.cwd,
          cachedExpandHint,
          this.hints,
          effectiveSection,
        );
        if (tree !== paddedSource || width !== paddedWidth || pad !== paddedPad) {
          padded = padOutputLines(tree, width, pad);
          paddedSource = tree;
          paddedWidth = width;
          paddedPad = pad;
        }
        lastRawOutputPad = this.outputPad;
        lastPresentationGen = presentation.cacheGeneration;
        lastRow = current;
        lastLiveRow = liveRow;
        lastRowRevision = current.revision;
        lastRowGeneration = current.generation;
        lastResultsRevision = resultsRevision;
        lastSection = effectiveSection;
        lastExpanded = this.expanded;
        lastCwd = this.cwd;
        lastHints = this.hints;
        lastTheme = this.theme;
        lastThemeToken = themeToken;
        lastAppearance = appearance;
        lastNoColor = noColor;
        lastGrammarFull = grammarFull;
        return padded;
      },
    };
  };

  const bindCall = (context: RenderContext, theme: Theme): RowView => {
    const state = context.state as RowState;
    const storeRow = store.get(context.toolCallId);
    let view = state.codemodeView;
    const resolveCallSection = (live: CodemodeRow | undefined): CodemodeTreeSection => {
      if (state.hasResultSlot) return "header";
      // Cold calls (e.g. HTML export or other-branch rows not in the live store) render only
      // a standalone title without misleading "Preparing · 0 calls · (No output)" body lines.
      if (!live) return "call_title";
      // Rows already settled when renderCall first mounts (active-branch HTML export or history
      // replay) always pair with renderResult, so renderCall emits only the header and never
      // duplicates the body. Rows mounted while running keep rendering "full" until renderResult mounts.
      if (state.mountedSettled && live.priority >= 2) return "header";
      return "full";
    };
    if (!view) {
      state.mountedSettled = Boolean(storeRow && storeRow.priority >= 2);
      // Never mutate the persistent branch store from renderCall; real session/execution events
      // own CodemodeStore entries so exporting other branches never pollutes /inspect or evicts rows.
      const row = storeRow ?? buildEphemeralPendingRow(context.toolCallId, context.args);
      view = createRowView(
        row,
        context,
        theme,
        resolveCallSection(storeRow),
        true,
        resolveCallSection,
      );
      state.codemodeView = view;
    } else if (storeRow && view.generation === store.generation && !view.row.evicted) {
      view.row = storeRow;
    }
    view.theme = theme;
    view.expanded = context.expanded;
    view.cwd = context.cwd;
    view.outputPad = normalizeOutputPad(context.outputPad);
    view.context = context;
    view.section = resolveCallSection(storeRow);
    // Register invalidator for this toolCallId so real tool_execution_start events refresh
    // a mounted TUI row even if renderCall ran before the first execution event.
    if (storeRow || context.isPartial) {
      invalidators.set(context.toolCallId, context.invalidate);
    }
    return view;
  };

  pi.registerToolRenderer((name, next) =>
    name !== "codemode"
      ? next()
      : {
          renderShell: "self",
          renderCall(_args, theme, context) {
            return bindCall(context, theme);
          },
          renderResult(result, options, theme, context) {
            const state = context.state as RowState;
            const firstResultSlot = !state.hasResultSlot;
            state.hasResultSlot = true;

            if (options.isPartial) {
              state.liveBound = true;
            }

            // Live TUI rows stay bound to the active-branch CodemodeStore (same generation).
            // Cold HTML export or branch-mismatched rows use an isolated ephemeral row so
            // renderResult never mutates the store or leaks live child captures across branches.
            const liveRow = store.get(context.toolCallId);
            const useLiveStore = Boolean(
              liveRow
              && !liveRow.evicted
              && (state.liveBound || liveRow.priority >= 2)
              && (!state.codemodeView || state.codemodeView.generation === store.generation),
            );

            const row = useLiveStore
              ? liveRow!
              : buildEphemeralRow(
                  context.toolCallId,
                  context.args,
                  result,
                  Boolean(context.isError),
                  options.isPartial ? undefined : context.durationMs,
                );

            // Cold/HTML export renders a standalone title in renderCall ("call_title") and the
            // complete status + summary + calls + output ("full") in renderResult so both slots
            // stay coherent even when renderCall was already serialized to HTML before renderResult.
            const resultSection: CodemodeTreeSection = useLiveStore ? "body" : "full";

            if (state.codemodeView && useLiveStore) {
              state.codemodeView.row = row;
              state.codemodeView.section = "header";
              if (firstResultSlot) {
                state.codemodeView.invalidate();
              }
            }

            let resultView = state.codemodeResultView;
            if (!resultView || !useLiveStore) {
              resultView = createRowView(row, context, theme, resultSection, useLiveStore);
              state.codemodeResultView = resultView;
            } else {
              resultView.row = row;
              resultView.theme = theme;
              resultView.expanded = options.expanded;
              resultView.cwd = context.cwd;
              resultView.outputPad = normalizeOutputPad(context.outputPad);
              resultView.context = context;
              resultView.section = resultSection;
              resultView.invalidate();
            }
            if (useLiveStore) {
              invalidators.set(context.toolCallId, context.invalidate);
            }
            return resultView;
          },
        },
  );

  pi.registerCommand("inspect", {
    description: "Inspect the latest codemode execution on this branch",
    async handler(_args, ctx) {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("Codemode inspection requires the terminal UI.", "info");
        return;
      }
      const row = store.latest();
      if (!row) {
        ctx.ui.notify("No codemode execution on this branch.", "info");
        return;
      }
      const activeKeys = services.getKeybindings?.();
      if (activeKeys && activeKeys.getKeys("tui.select.cancel").length === 0) {
        ctx.ui.notify("Configure a tui.select.cancel keybinding before opening /inspect.", "warning");
        return;
      }
      const generation = store.generation;
      await ctx.ui.custom<void>((tui, initialTheme, keys, done) => {
        const hints = hostKeybindingHints({}, keys);
        const inspectorActions = [
          "tui.select.cancel",
          "tui.input.tab",
          "tui.select.down",
          "tui.select.up",
          "tui.select.pageDown",
          "tui.select.pageUp",
        ] as const;
        const formatFooter = (): readonly [string, string] => {
          const shiftTabOccupied = inspectorActions.some((action) =>
            keys.getKeys(action).some((key) => String(key).toLowerCase() === "shift+tab"),
          );
          const tabKey = hints.keyText("tui.input.tab");
          const viewKeys = [tabKey, shiftTabOccupied ? "" : "shift+tab"].filter(Boolean).join("/");
          const callKeys = [hints.keyText("tui.select.up"), hints.keyText("tui.select.down")].filter(Boolean).join("/");
          const scrollKeys = [hints.keyText("tui.select.pageUp"), hints.keyText("tui.select.pageDown")].filter(Boolean).join("/");
          const nav = [
            viewKeys ? `${viewKeys}: view` : "",
            callKeys ? `${callKeys}: call` : "",
            scrollKeys ? `${scrollKeys}: scroll` : "",
          ].filter(Boolean).join(" · ");
          const cancelKey = hints.keyText("tui.select.cancel");
          const closeLine = cancelKey ? `${cancelKey}: close` : "";
          return [nav, closeLine];
        };
        const footer = formatFooter();
        const state: InspectorState = {
          tab: "Calls",
          selected: 0,
          scroll: 0,
          selectedId: row.calls[0]?.id,
        };
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          store.listeners.delete(update);
          done();
        };
        const update = (changed?: CodemodeRow) => {
          if (store.generation !== generation) {
            close();
            return;
          }
          if (!changed || changed.id === row.id) tui.requestRender();
        };
        store.listeners.add(update);
        return {
          invalidate() {
            presentation.clearInspector();
          },
          dispose() {
            store.listeners.delete(update);
            closed = true;
          },
          render(width) {
            const theme = ctx.ui.theme ?? initialTheme;
            const inner = Math.max(1, width - 4);
            const height = Math.max(4, Math.min(30, tui.terminal.rows - 8));
            if (state.selectedId) {
              const found = row.calls.findIndex((c) => c.id === state.selectedId);
              if (found >= 0) state.selected = found;
            }
            state.selected = Math.max(0, Math.min(state.selected, Math.max(0, row.calls.length - 1)));
            state.selectedId = row.calls[state.selected]?.id;
            const detailWidth = state.tab === "Calls" && inner >= 90 ? inner - Math.floor(inner * 0.4) - 3 : inner;
            const detail = presentation.detail(row, state, theme, detailWidth, ctx.cwd, hints);
            if (services.skin) {
              const paint = createToolPaint(theme);
              return services.skin
                .inspectorFrame(
                  {
                    title: "Codemode inspector",
                    status: row.status,
                    durationMs: row.durationMs,
                    tab: state.tab,
                    calls: row.calls,
                    formatCallName: callLabel,
                    selected: state.selected,
                    scroll: state.scroll,
                    detail,
                    footer,
                    width,
                    height,
                  },
                  paint,
                )
                .map((line) => fitToWidth(line, width, ASCII_ELLIPSIS_OPTIONS));
            }
            const body = renderInspector(row, state, theme, inner, height, detail, footer);
            const bgAnsi = typeof theme.getBgAnsi === "function" ? theme.getBgAnsi("toolPendingBg") : "";
            return [
              theme.fg("borderMuted", `┌${"─".repeat(Math.max(0, width - 2))}┐`),
              ...body.map((line) => {
                const padded = `│ ${line}${" ".repeat(Math.max(0, inner - measureVisibleWidth(line)))} │`;
                return bgAnsi ? paintOverlayBackground(padded, width, bgAnsi) : theme.bg("toolPendingBg", padded);
              }),
              theme.fg("borderMuted", `└${"─".repeat(Math.max(0, width - 2))}┘`),
            ].map((line) => fitToWidth(line, width, ASCII_ELLIPSIS_OPTIONS));
          },
          handleInput(data) {
            if (keys.matches(data, "tui.select.cancel")) {
              close();
              return;
            }
            const tabs = ["Calls", "Script", "Output"] as const;
            if (keys.matches(data, "tui.input.tab")) {
              state.tab = tabs[(tabs.indexOf(state.tab) + 1) % 3]!;
              state.scroll = 0;
            } else if (keys.matches(data, "tui.select.down")) {
              state.selected = Math.min(Math.max(0, row.calls.length - 1), state.selected + 1);
              state.selectedId = row.calls[state.selected]?.id;
              state.scroll = 0;
            } else if (keys.matches(data, "tui.select.up")) {
              state.selected = Math.max(0, state.selected - 1);
              state.selectedId = row.calls[state.selected]?.id;
              state.scroll = 0;
            } else if (keys.matches(data, "tui.select.pageDown")) {
              state.scroll += 5;
            } else if (keys.matches(data, "tui.select.pageUp")) {
              state.scroll = Math.max(0, state.scroll - 5);
            } else if (matchesKey(data, "shift+tab")) {
              state.tab = tabs[(tabs.indexOf(state.tab) + 2) % 3]!;
              state.scroll = 0;
            } else {
              return;
            }
            tui.requestRender();
          },
        };
      }, { overlay: true, overlayOptions: { width: "95%", maxHeight: "90%", anchor: "center" } });
    },
  });
}
