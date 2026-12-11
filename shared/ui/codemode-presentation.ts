import { resolve } from "node:path";
import {
  type BashToolDetails,
  type ReadToolDetails,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import type { GroupLayout } from "./native-tools.js";
import type { ReadMember, ReadRow } from "./read-groups.js";
import type { BashMember } from "./bash-groups.js";
import { ToolRenderCache } from "./render-cache.js";
import { clean, inline } from "./codemode-data.js";
import { type CodemodeCall, type CodemodeRow, CodemodeStore } from "./codemode-model.js";
import {
  callLabel,
  type CodemodeTreeSection,
  duration,
  type InspectorState,
  renderCodemodeTree,
  statusColor,
  wrapDetail,
} from "./codemode-view.js";
import { hostKeybindingHints, type HostKeybindingHints } from "./keybinding-hints.js";
import {
  createToolPaint,
  formatModelCost,
  isRemoteTool,
  prepareRemotePreview,
  resolveCodemodeCallPreviewStatus,
  type NestedExtraRenderer,
  type PreviewStatus,
  type ToolPresentationSkin,
  type ToolPreview,
} from "./mcp-tool-preview.js";
import { renderRemotePreviewBody } from "./mcp-tool-renderers.js";
import { redactDisplayText, redactValueBounded } from "./sanitize.js";
import { getHighlightGrammarEpoch, highlightCodeBlockCached } from "./syntax-palette.js";
import { getThemeMemoToken, getToolThemeFingerprint } from "./theme-fingerprint.js";
import { isNoColor } from "./tool-preview-lines.js";

type ToolRenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];

const defaultHints = hostKeybindingHints({});
const MAX_SCRIPT_HIGHLIGHT_LINES = 2000;
const MAX_HIGHLIGHT_LINE_CHARS = 4096;
const MAX_NATIVE_NESTED_TEXT = 8192;

const themeKeyIntern = new Map<string, string>();
let nextThemeKeyId = 1;
const themeBaseCache = new WeakMap<object, Map<string, string>>();

function internThemeKey(full: string): string {
  let id = themeKeyIntern.get(full);
  if (id === undefined) {
    id = `t${nextThemeKeyId++}`;
    themeKeyIntern.set(full, id);
  }
  return id;
}

/**
 * Value fingerprint of the hints that codemode rows and nested renderers can show. Nested
 * renderers (codemode children, native read/bash/edit/write) only query `app.tools.expand`, via
 * keyText or keyHint with their own description; the probe captures the host's hint formatting.
 * Hosts pass a fresh hints wrapper on every update, so object identity is not a usable key.
 */
export const hintsKey = (hints: HostKeybindingHints): string =>
  `${hints.keyText("app.tools.expand")}\0${hints.keyHint("app.tools.expand", "\u0001")}`;

export const themeKey = (
  theme: Theme,
  includesDiff = true,
  skin?: ToolPresentationSkin,
  extraFingerprint = "",
): string => {
  const token = getThemeMemoToken(theme);
  if (token) {
    const noColor = isNoColor() ? "1" : "0";
    const appearance = theme.appearance ?? "";
    const boldSample = theme.bold("x");
    const grammar = includesDiff ? getHighlightGrammarEpoch(theme) : "";
    const slot = `${skin?.cacheId ?? ""}\0${includesDiff ? "1" : "0"}\0${noColor}\0${appearance}\0${boldSample}\0${grammar}`;
    let bySlot = themeBaseCache.get(token);
    let baseId = bySlot?.get(slot);
    if (baseId === undefined) {
      const skinFp = skin ? `${skin.cacheId}\0${skin.themeFingerprint(theme, includesDiff)}` : "";
      baseId = internThemeKey(getToolThemeFingerprint(theme, { syntax: includesDiff, extra: skinFp }));
      if (!bySlot) {
        bySlot = new Map();
        themeBaseCache.set(token, bySlot);
      }
      bySlot.set(slot, baseId);
    }
    return extraFingerprint ? `${baseId}\0${extraFingerprint}` : baseId;
  }
  const skinFp = skin ? `${skin.cacheId}\0${skin.themeFingerprint(theme, includesDiff)}` : "";
  const extra = extraFingerprint ? `${skinFp}\0${extraFingerprint}` : skinFp;
  return getToolThemeFingerprint(theme, { syntax: includesDiff, extra });
};

function mapCallStatusToPreview(status: CodemodeCall["status"]): PreviewStatus {
  if (status === "running") return "running";
  if (status === "ok") return "completed";
  if (status === "cancelled") return "cancelled";
  if (status === "unknown") return "unknown";
  return "failed";
}

/** Bounded derived strings only: native components never retain nested execution results. */
export class CodemodePresentation {
  private cache = new ToolRenderCache({ layoutBytes: 4 * 1024 * 1024, countBytes: 128 * 1024 });
  private scope = this.cache.scope();
  private generation = 0;
  private inspectorGeneration = 0;
  private extraFpCache = new WeakMap<CodemodeRow, { revision: number; themeToken: object; noColor: boolean; appearance: string; fp: string }>();
  private extraRendererFpCache = new WeakMap<NestedExtraRenderer, { themeToken: object; noColor: boolean; appearance: string; grammar: string; fp: string }>();
  private childRenderCache = new WeakMap<CodemodeCall, { generation: number; callRev: number; capRev: number | undefined; width: number; cwd: string; themeFp: string; hintKey: string; lines: string[] }>();
  private nestedRemotePreviews = new WeakMap<CodemodeCall, { callRev: number; capRev: number | undefined; preview: ToolPreview }>();
  private nestedMutationStates = new WeakMap<CodemodeCall, Record<string, unknown>>();

  constructor(
    readonly store: CodemodeStore,
    private readonly natives: ReadonlyMap<string, ToolRenderers>,
    private readonly layout: GroupLayout,
    private readonly skin?: ToolPresentationSkin,
    private readonly nestedExtras?: ReadonlyMap<string, NestedExtraRenderer>,
  ) {}

  get cacheGeneration(): number {
    return this.generation;
  }

  clear(): void {
    this.generation++;
    this.inspectorGeneration++;
    this.cache.clear();
    this.scope = this.cache.scope();
    this.childRenderCache = new WeakMap();
    this.nestedRemotePreviews = new WeakMap();
    this.nestedMutationStates = new WeakMap();
  }

  /** Invalidate only /inspect detail entries without wiping unrelated session codemode trees. */
  clearInspector(): void {
    this.inspectorGeneration++;
  }

  stats() {
    return this.cache.stats();
  }

  private extraThemeFingerprint(theme: Theme, row: CodemodeRow, expanded: boolean): string {
    if (!expanded || !this.nestedExtras || this.nestedExtras.size === 0) return "";
    const themeToken = getThemeMemoToken(theme);
    const noColor = isNoColor();
    const appearance = themeToken ? (theme.appearance ?? "") : "";
    if (themeToken) {
      const cached = this.extraFpCache.get(row);
      if (
        cached
        && cached.revision === row.revision
        && cached.themeToken === themeToken
        && cached.noColor === noColor
        && cached.appearance === appearance
      ) {
        return cached.fp;
      }
    }
    const parts: string[] = [];
    const seen = new Set<string>();
    for (const call of row.calls) {
      if (seen.has(call.name)) continue;
      const renderer = this.nestedExtras.get(call.name);
      if (renderer) {
        seen.add(call.name);
        parts.push(`${call.name}:${renderer.themeFingerprint(theme)}`);
      }
    }
    const fp = parts.length > 0 ? internThemeKey(parts.join("\0")) : "";
    if (themeToken) {
      this.extraFpCache.set(row, { revision: row.revision, themeToken, noColor, appearance, fp });
    }
    return fp;
  }

  private getExtraRendererFp(
    renderer: NestedExtraRenderer,
    theme: Theme,
    themeToken: object | undefined,
    noColor: boolean,
    appearance: string,
    grammar: string,
  ): string {
    if (themeToken !== undefined) {
      const cached = this.extraRendererFpCache.get(renderer);
      if (
        cached
        && cached.themeToken === themeToken
        && cached.noColor === noColor
        && cached.appearance === appearance
        && cached.grammar === grammar
      ) {
        return cached.fp;
      }
      const fp = renderer.themeFingerprint(theme);
      this.extraRendererFpCache.set(renderer, { themeToken, noColor, appearance, grammar, fp });
      return fp;
    }
    return renderer.themeFingerprint(theme);
  }

  tree(
    row: CodemodeRow,
    theme: Theme,
    width: number,
    expanded: boolean,
    cwd: string,
    expandHint: string,
    hints: HostKeybindingHints = defaultHints,
    section: CodemodeTreeSection = "full",
  ): string[] {
    // Result cache eviction can make an earlier child's body unavailable without changing its status.
    const hintKey = hintsKey(hints);
    const extraFp = this.extraThemeFingerprint(theme, row, expanded);
    const treeThemeFp = themeKey(theme, expanded, this.skin, extraFp);
    const key = [
      "tree",
      section,
      this.scope.identity(row),
      row.generation,
      row.revision,
      expanded || row.failures.size > 0 ? row.resultsRevision : 0,
      width,
      expanded,
      cwd,
      expandHint,
      treeThemeFp,
      hintKey,
    ].join("\0");
    return this.scope.lines(key, () => {
      let cachedNoSyntaxKey: string | undefined;
      let cachedWithSyntaxKey: string | undefined;
      const memoToken = getThemeMemoToken(theme);
      const noColor = isNoColor();
      const appearance = memoToken ? (theme.appearance ?? "") : "";
      const grammar = memoToken ? getHighlightGrammarEpoch(theme) : "";
      return renderCodemodeTree(row, {
        theme,
        width,
        expanded,
        expandHint,
        skin: this.skin,
        section,
        resolveCallStatus: (call) => resolveCodemodeCallPreviewStatus(call, this.store.results.get(call.id)?.result.details),
        child: (call, available, colors) => {
          const baseProvider = (includesSyntax: boolean) => {
            if (colors !== theme) return themeKey(colors, includesSyntax, this.skin);
            if (includesSyntax) return (cachedWithSyntaxKey ??= themeKey(theme, true, this.skin));
            return (cachedNoSyntaxKey ??= themeKey(theme, false, this.skin));
          };
          return this.childWithThemeCache(call, available, colors, cwd, hints, hintKey, baseProvider, colors === theme ? memoToken : getThemeMemoToken(colors), noColor, appearance, grammar);
        },
      });
    });
  }

  child(
    call: CodemodeCall,
    width: number,
    theme: Theme,
    cwd: string,
    hints: HostKeybindingHints = defaultHints,
    hintKey = hintsKey(hints),
  ): string[] {
    const memoToken = getThemeMemoToken(theme);
    const noColor = isNoColor();
    const appearance = memoToken ? (theme.appearance ?? "") : "";
    const grammar = memoToken ? getHighlightGrammarEpoch(theme) : "";
    return this.childWithThemeCache(
      call,
      width,
      theme,
      cwd,
      hints,
      hintKey,
      (includesSyntax) => themeKey(theme, includesSyntax, this.skin),
      memoToken,
      noColor,
      appearance,
      grammar,
    );
  }

  private childWithThemeCache(
    call: CodemodeCall,
    width: number,
    theme: Theme,
    cwd: string,
    hints: HostKeybindingHints,
    hintKey: string,
    resolveBaseThemeKey: (includesSyntax: boolean) => string,
    memoToken: object | undefined,
    noColor: boolean,
    appearance: string,
    grammar: string,
  ): string[] {
    const captured = this.store.results.get(call.id);
    const capRev = captured?.revision;
    const extraRenderer = this.nestedExtras?.get(call.name);
    const isRemote = isRemoteTool(call.name);
    const includesSyntax =
      call.name === "edit"
      || call.name === "write"
      || call.name === "bash"
      || call.name === "read"
      || call.name === "powershell"
      || isRemote;
    const baseThemeFp = resolveBaseThemeKey(includesSyntax);
    const extraFp = extraRenderer
      ? this.getExtraRendererFp(extraRenderer, theme, memoToken, noColor, appearance, grammar)
      : "";
    const fullThemeFp = extraFp ? `${baseThemeFp}\0${extraFp}` : baseThemeFp;

    if (memoToken !== undefined) {
      const fast = this.childRenderCache.get(call);
      if (
        fast
        && fast.generation === this.generation
        && fast.callRev === call.revision
        && fast.capRev === capRev
        && fast.width === width
        && fast.cwd === cwd
        && fast.themeFp === fullThemeFp
        && fast.hintKey === hintKey
      ) {
        return fast.lines;
      }
    }

    const key = `child\0${this.scope.identity(call)}\0${call.revision}\0${capRev ?? "missing"}\0${width}\0${fullThemeFp}\0${hintKey}`;

    const lines = this.scope.lines(key, () => {
      const paint = createToolPaint(theme);
      const costPart = call.cost ? ` · ${formatModelCost(call.cost)}` : "";
      const heading = paint.fg(
        statusColor(call.status),
        `${callLabel(call)} · ${call.status}${call.durationMs === undefined ? "" : ` · ${duration(call.durationMs)}`}${costPart}`,
      );

      // 1. Model helper calls (`models.*`) render directly from parent metadata (including cost),
      // independent of whether a raw ResultCapture exists in memory.
      if (call.model) {
        const lines = [heading];
        if (call.error) lines.push(paint.fg("error", redactDisplayText(clean(call.error, 512))));
        return wrapDetail(lines, width);
      }

      // 2. Nested MCP & MCP resource calls (and historical tool_search) reuse the shared preview
      // even when raw child results were evicted or restored from metadata only.
      if (isRemote && this.skin) {
        const capRev = captured?.revision;
        let cachedPreview = this.nestedRemotePreviews.get(call);
        let preview: ToolPreview;
        if (cachedPreview && cachedPreview.callRev === call.revision && cachedPreview.capRev === capRev) {
          preview = cachedPreview.preview;
        } else {
          const rawContent = captured
            ? captured.result.content
            : (call.error ? [{ type: "text" as const, text: call.error }] : []);
          // Let shared classifyRemoteFailureStatus classify timeout/abort errors instead of forcing "failed".
          const statusOverride = call.status === "error" ? undefined : mapCallStatusToPreview(call.status);
          preview = prepareRemotePreview({
            toolName: call.name,
            args: call.args,
            result: { content: rawContent, details: captured?.result.details },
            isPartial: call.status === "running",
            isError: call.status === "error" || call.status === "cancelled",
            executionStarted: true,
            durationMs: call.durationMs,
            showImages: false,
            statusOverride,
            availability: captured ? (captured.complete ? "complete" : "limited") : "missing",
          });
          this.nestedRemotePreviews.set(call, { callRev: call.revision, capRev, preview });
        }
        const head = this.skin.heading(preview, paint, width, "tree");
        const body = renderRemotePreviewBody({
          preview,
          skin: this.skin,
          theme,
          width,
          expanded: false,
          isPartial: call.status === "running",
          showImages: false,
          expandKeys: "",
          surface: "tree",
        });
        return [...head, ...body];
      }

      // 3. Nested explore / powershell tools via pure line-returning adapters from the active plugin
      // only when a complete captured result is available; restored metadata falls back honestly.
      if (extraRenderer && captured?.complete && call.argsComplete && width >= 12) {
        const rendered = extraRenderer.render(
          call,
          captured,
          theme,
          width,
          hints.keyText("app.tools.expand"),
        );
        if (rendered.length > 0) return rendered;
      }

      const fallback = () => {
        const lines = [heading];
        if (!call.argsComplete) lines.push(paint.fg("dim", "Arguments incomplete or omitted"));
        if (!captured) {
          lines.push(paint.fg("dim", call.status === "running" ? "Running…" : "Raw result unavailable; history or cache limit"));
        } else {
          const prefix = redactDisplayText(captured.result.content.map((block) => clean(block.text, 8192)).join("\n"));
          const prefixLines = prefix.split("\n");
          for (let i = 0; i < Math.min(16, prefixLines.length); i++) lines.push(prefixLines[i]!);
          if (!captured.complete || prefixLines.length > 16) {
            lines.push(paint.fg("dim", "Preview limited; inspect captured output"));
          }
        }
        return lines;
      };

      if (!captured?.complete || !call.argsComplete || width < 12) {
        return wrapDetail(fallback(), width);
      }

      const totalCapturedChars = captured.result.content.reduce((sum, b) => sum + b.text.length, 0);
      if (totalCapturedChars > MAX_NATIVE_NESTED_TEXT && (call.name === "read" || call.name === "bash")) {
        return wrapDetail(fallback(), width);
      }

      const status = call.status === "running" ? "running" : call.status === "ok" ? "completed" : "failed";
      const result = captured.result;

      if (call.name === "read" && typeof call.args.path === "string") {
        const member: ReadRow = {
          id: call.id,
          cache: this.scope,
          path: clean(call.args.path),
          fullPath: resolve(cwd, call.args.path),
          offset: typeof call.args.offset === "number" ? call.args.offset : undefined,
          limit: typeof call.args.limit === "number" ? call.args.limit : undefined,
          status,
          content: result.content,
          details: result.details as ReadToolDetails,
          revision: call.revision,
        };
        const group: { members: ReadMember[]; version: number } = { members: [], version: 0 };
        const row = { ...member, group };
        group.members.push(row);
        return this.layout.read(row, true, theme, width, "");
      }

      if (call.name === "bash" && typeof call.args.command === "string") {
        const member: BashMember = {
          id: call.id,
          cache: this.scope,
          group: { members: [] },
          command: call.args.command,
          commandRevision: call.revision,
          outputRevision: captured.revision,
          status,
          content: result.content,
          details: result.details as BashToolDetails,
        };
        member.group.members.push(member);
        return this.layout.bash(member.group, true, theme, width, "");
      }

      if (call.name === "edit" || call.name === "write") {
        const renderer = this.natives.get(call.name);
        if (renderer?.renderCall && renderer.renderResult) {
          let nestedState = this.nestedMutationStates.get(call);
          if (!nestedState) {
            nestedState = {};
            this.nestedMutationStates.set(call, nestedState);
          }
          const context: ToolRenderContext = {
            ...hints,
            toolCallId: call.id,
            args: call.args,
            state: nestedState,
            lastComponent: undefined,
            cwd,
            executionStarted: true,
            argsComplete: true,
            isPartial: call.status === "running",
            expanded: true,
            showImages: false,
            isError: call.status !== "ok" && call.status !== "running",
            durationMs: call.durationMs,
            outputPad: 0,
            invalidate() {},
          };
          const a = renderer.renderCall(call.args, theme, context);
          const b = renderer.renderResult(
            { ...result, details: result.details },
            { expanded: true, isPartial: context.isPartial },
            theme,
            context,
          );
          const out = [...a.render(width), ...b.render(width)];
          // Release ephemeral components so nested state retains only bounded parsed diff metadata.
          nestedState.callComponent = undefined;
          nestedState.resultRenderComponent = undefined;
          return out;
        }
      }

      return wrapDetail(fallback(), width);
    });
    if (memoToken !== undefined) {
      this.childRenderCache.set(call, {
        generation: this.generation,
        callRev: call.revision,
        capRev,
        width,
        cwd,
        themeFp: fullThemeFp,
        hintKey,
        lines,
      });
    }
    return lines;
  }

  detail(
    row: CodemodeRow,
    state: InspectorState,
    theme: Theme,
    width: number,
    cwd: string,
    hints: HostKeybindingHints = defaultHints,
  ): string[] {
    const call = row.calls[state.selected];
    const captured = call && this.store.results.get(call.id);
    const includesSyntax =
      (state.tab === "Script" && Boolean(this.skin))
      || (state.tab === "Output" && Boolean(this.skin))
      || (state.tab === "Calls" && (
        call?.name === "edit"
        || call?.name === "write"
        || call?.name === "bash"
        || (call ? isRemoteTool(call.name) : false)
      ));
    const hintKey = hintsKey(hints);
    const key = [
      "inspect",
      this.inspectorGeneration,
      this.scope.identity(row),
      state.tab,
      state.tab === "Calls" ? `${call?.id}:${call?.revision}:${captured?.revision}` : row.revision,
      width,
      themeKey(theme, includesSyntax, this.skin),
      hintKey,
    ].join("\0");

    return this.scope.lines(key, () => {
      const paint = createToolPaint(theme);
      if (state.tab === "Script") {
        const rawLines = (row.code || "Script unavailable").split("\n");
        const clippedNotice = row.code.length >= 65536 ? ["Script preview limited to 64 Ki characters"] : [];
        if (this.skin && row.code && !isNoColor()) {
          const highlightable = rawLines.slice(0, MAX_SCRIPT_HIGHLIGHT_LINES);
          const safeForHighlight = highlightable.every((l) => l.length <= MAX_HIGHLIGHT_LINE_CHARS);
          let styled: readonly string[] = highlightable;
          if (safeForHighlight) {
            try {
              styled = highlightCodeBlockCached(highlightable, "javascript", theme);
            } catch {
              styled = highlightable;
            }
          }
          const numWidth = String(rawLines.length).length;
          const numbered = styled.map((line, index) => `${paint.fg("dim", String(index + 1).padStart(numWidth))}  ${line}`);
          const tail = rawLines.slice(MAX_SCRIPT_HIGHLIGHT_LINES).map((line, offset) =>
            `${paint.fg("dim", String(MAX_SCRIPT_HIGHLIGHT_LINES + offset + 1).padStart(numWidth))}  ${line}`,
          );
          return wrapDetail([...numbered, ...tail, ...clippedNotice], width);
        }
        return wrapDetail([...rawLines, ...clippedNotice], width);
      }

      if (state.tab === "Output") {
        const rawOut = row.output ? redactDisplayText(row.output) : "(No output)";
        const extraNotices = [
          ...(row.output.length >= 65536 ? ["Output preview limited to 64 Ki characters"] : []),
          ...(row.outputPath ? [`Full output: ${row.outputPath}`] : []),
        ];
        return wrapDetail([...rawOut.split("\n"), ...extraNotices], width);
      }

      if (!call) return [row.incomplete ? "Call metadata unavailable" : "No calls"];
      const costLine = call.cost ? [`Cost: ${formatModelCost(call.cost)}`] : [];
      const safeArgs = redactValueBounded(call.args, 8192).value ?? {};
      const head = [
        callLabel(call),
        `Status: ${call.status} · ${duration(call.durationMs)}`,
        ...costLine,
        `Started: ${call.startMs === undefined ? "unavailable" : `+${duration(call.startMs)}`}`,
        `Parent: ${inline(call.parentId)}`,
        ...clean(JSON.stringify(safeArgs, null, 2), 8192).split("\n"),
        ...(!call.argsComplete ? ["Arguments incomplete or omitted"] : []),
      ];
      const raw = captured
        ? captured.result.content.flatMap((block) => redactDisplayText(clean(block.text, 32768)).split("\n"))
        : ["Raw result unavailable; history or cache limit"];
      const notice = captured && !captured.complete
        ? ["Captured result truncated; full child result was not retained"]
        : [];
      const rich = (captured?.complete && ["edit", "write"].includes(call.name)) || (this.skin && isRemoteTool(call.name))
        ? this.child(call, width, theme, cwd, hints, hintKey)
        : [];
      return [...wrapDetail(head, width), ...rich, ...wrapDetail(["Raw child output", ...raw, ...notice], width)];
    });
  }
}
