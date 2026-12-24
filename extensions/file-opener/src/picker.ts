import { relative, sep, win32 } from "node:path";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  formatPlaceSuffix,
  placeKey,
  type OpenPlan,
  type Reference,
  type Result,
  type Scope,
} from "./model.js";
import { lexBody } from "./pi-markdown.js";
import { collectReferences } from "./references.js";

export interface LatestReply {
  readonly entryId: string;
  readonly bodies: readonly string[];
}

export interface PickerChoice {
  readonly label: string;
  readonly plan: OpenPlan;
}

export interface PickerSessionBridge {
  readonly scope: Scope;
  readonly epoch: number;
  readonly signal: AbortSignal;
  readonly isStreaming: boolean;
  readonly configStatusSummary: () => string;
  reloadConfig(): Promise<Result<string>>;
  prepareFresh(refs: readonly Reference[]): Promise<readonly Result<OpenPlan>[]>;
  open(plan: OpenPlan): Promise<void>;
}

/**
 * Find the most recent assistant message with at least one non-empty `text` block
 * from `sessionManager.buildContextEntries()` (matching InteractiveMode's visible transcript).
 */
export function findLatestAssistantReply(
  sessionManager: ExtensionContext["sessionManager"],
): LatestReply | undefined {
  const entries = sessionManager.buildContextEntries();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as {
      readonly id?: string;
      readonly type?: string;
      readonly message?: {
        readonly role?: string;
        readonly content?: unknown;
      };
    };
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    const content = entry.message.content;
    if (!Array.isArray(content)) continue;

    const bodies: string[] = [];
    for (const part of content) {
      if (
        part
        && typeof part === "object"
        && (part as { type?: unknown }).type === "text"
        && typeof (part as { text?: unknown }).text === "string"
        && (part as { text: string }).text.trim().length > 0
      ) {
        bodies.push((part as { text: string }).text);
      }
    }
    if (bodies.length > 0) {
      return {
        entryId: typeof entry.id === "string" ? entry.id : `idx:${i}`,
        bodies,
      };
    }
  }
  return undefined;
}

export function extractReplyReferences(bodies: readonly string[], platform: NodeJS.Platform): readonly Reference[] {
  const refs: Reference[] = [];
  for (const body of bodies) {
    const tokens = lexBody(body);
    for (const hit of collectReferences(tokens, platform)) {
      refs.push(hit.ref);
    }
  }
  return refs;
}

export function formatDisplayPath(realPath: string, scope: Scope): string {
  const pathApi = scope.platform === "win32" ? win32 : { relative, sep };
  const rel = pathApi.relative(scope.cwd, realPath);
  const insideCwd =
    rel === ""
    || (rel !== ".." && !rel.startsWith(`..${pathApi.sep}`) && !(scope.platform === "win32" ? win32.isAbsolute(rel) : rel.startsWith("/")));
  if (insideCwd && rel) {
    return rel.split(pathApi.sep).join("/");
  }
  if (scope.home) {
    const homeRel = pathApi.relative(scope.home, realPath);
    const insideHome =
      homeRel !== ""
      && homeRel !== ".."
      && !homeRel.startsWith(`..${pathApi.sep}`)
      && !(scope.platform === "win32" ? win32.isAbsolute(homeRel) : homeRel.startsWith("/"));
    if (insideHome) {
      return `~/${homeRel.split(pathApi.sep).join("/")}`;
    }
  }
  return realPath;
}

/**
 * Deduplicate validated plans preserving first-appearance order:
 * - Same canonical `(realPath, place)` merges into the first entry.
 * - If a file appears both with an explicit location (`:42`) and bare, drop the redundant bare entry.
 */
export function buildPickerChoices(plans: readonly OpenPlan[], scope: Scope): readonly PickerChoice[] {
  const locatedRealPaths = new Set<string>();
  for (const plan of plans) {
    if (plan.ref.place) {
      locatedRealPaths.add(plan.file.real);
    }
  }

  const seen = new Set<string>();
  const deduped: OpenPlan[] = [];
  for (const plan of plans) {
    if (!plan.ref.place && locatedRealPaths.has(plan.file.real)) {
      continue;
    }
    const key = `${plan.file.real}\0${placeKey(plan.ref.place)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(plan);
  }

  const padWidth = Math.max(2, String(deduped.length).length);
  return deduped.map((plan, index) => {
    const num = String(index + 1).padStart(padWidth, "0");
    const display = `${formatDisplayPath(plan.file.real, scope)}${formatPlaceSuffix(plan.ref.place)}`;
    return {
      label: `${num}  ${display}  ·  ${plan.match.id}`,
      plan,
    };
  });
}

export async function runOpenCommand(
  args: string,
  ctx: ExtensionCommandContext,
  session: PickerSessionBridge,
): Promise<void> {
  const trimmed = args.trim();
  const sub = trimmed.toLowerCase();

  if (sub === "config" || sub === "status") {
    ctx.ui.notify(session.configStatusSummary(), "info");
    return;
  }

  if (sub === "reload") {
    const reloaded = await session.reloadConfig();
    if (reloaded.ok) {
      ctx.ui.notify(reloaded.value, "info");
    } else {
      ctx.ui.notify(`file-opener config reload failed: ${reloaded.detail ?? reloaded.reason}`, "warning");
    }
    return;
  }

  if (trimmed.length > 0) {
    ctx.ui.notify("Usage: /open [config|status|reload]", "warning");
    return;
  }

  if (ctx.mode !== "tui") {
    ctx.ui.notify("/open is only available in interactive TUI mode.", "warning");
    return;
  }

  if (session.isStreaming) {
    ctx.ui.notify("Wait for the current reply to finish.", "info");
    return;
  }

  const reply = findLatestAssistantReply(ctx.sessionManager);
  if (!reply) {
    ctx.ui.notify("No assistant reply in the current session.", "info");
    return;
  }

  const refs = extractReplyReferences(reply.bodies, session.scope.platform);
  if (refs.length === 0) {
    ctx.ui.notify("No openable files in the latest reply.", "info");
    return;
  }

  const startEpoch = session.epoch;
  const results = await session.prepareFresh(refs);
  if (session.epoch !== startEpoch) return;

  const plans: OpenPlan[] = [];
  let editorRequiredCount = 0;
  let configBlocked = false;
  for (const r of results) {
    if (r.ok) {
      plans.push(r.value);
    } else if (r.reason === "editorRequired") {
      editorRequiredCount++;
    } else if (r.reason === "config") {
      configBlocked = true;
    }
  }

  if (plans.length === 0) {
    if (configBlocked) {
      ctx.ui.notify("file-opener config is invalid; fix file-opener.json and run /open reload.", "warning");
    } else if (editorRequiredCount > 0) {
      ctx.ui.notify("Configure an explicit editor to open these files.", "info");
    } else {
      ctx.ui.notify("No openable files in the latest reply.", "info");
    }
    return;
  }

  const choices = buildPickerChoices(plans, session.scope);
  const byLabel = new Map<string, OpenPlan>(choices.map((c) => [c.label, c.plan]));
  const selectedLabel = await ctx.ui.select(
    "Open file",
    choices.map((c) => c.label),
    { signal: session.signal },
  );
  if (!selectedLabel) return;
  if (session.epoch !== startEpoch) return;

  // Verify the latest reply has not changed while the picker was open.
  const currentReply = findLatestAssistantReply(ctx.sessionManager);
  if (!currentReply || currentReply.entryId !== reply.entryId) {
    ctx.ui.notify("Conversation changed; run /open again.", "info");
    return;
  }

  const selectedPlan = byLabel.get(selectedLabel);
  if (!selectedPlan) return;
  await session.open(selectedPlan);
}
