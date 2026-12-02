import { readFileSync } from "node:fs";
import {
  parseSkillBlock,
  stripFrontmatter,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { SkillCatalog, SkillRecord } from "./catalog.js";
import { findMentions, hasMentionSigil } from "./grammar.js";

export const ACTIVATION_ENTRY_TYPE = "inline-skills/activation";
export const MAX_INJECT_BYTES = 128 * 1024;

export interface ActivationSkillSnapshot {
  name: string;
  location: string;
  baseDir: string;
  bytes: number;
  manualOnly: boolean;
  status: "loaded" | "omitted" | "unreadable";
  body?: string;
  error?: string;
}

export interface ActivationEntryV1 {
  v: 1;
  messageTimestamp: number;
  textHash: string;
  skills: ActivationSkillSnapshot[];
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function extractUserMessageText(message: { role: string; content?: unknown }): string {
  if (message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((p: unknown): p is { type: "text"; text: string } =>
      Boolean(p && typeof p === "object" && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string"),
    )
    .map((p) => p.text)
    .join("\n");
}

export function formatSkillXmlBlock(skill: ActivationSkillSnapshot): string {
  if (skill.status === "omitted") {
    return `<skill name="${skill.name}" location="${skill.location}">\n(Body omitted: ${formatBytes(skill.bytes)} exceeds inline injection budget. Read ${skill.location} before proceeding.)\n</skill>`;
  }
  return `<skill name="${skill.name}" location="${skill.location}">\nReferences are relative to ${skill.baseDir}.\n\n${skill.body ?? ""}\n</skill>`;
}

function activationKey(timestamp: number, textHash: string): string {
  return `${timestamp}:${textHash}`;
}

function collectBranchActivations(ctx: ExtensionContext): Map<string, ActivationEntryV1[]> {
  const index = new Map<string, ActivationEntryV1[]>();
  for (const item of ctx.sessionManager.getBranch()) {
    if (item.type === "custom" && item.customType === ACTIVATION_ENTRY_TYPE && item.data) {
      const data = item.data as ActivationEntryV1;
      if (data.v === 1 && Array.isArray(data.skills)) {
        const key = activationKey(data.messageTimestamp, data.textHash);
        const list = index.get(key) ?? [];
        list.push(data);
        index.set(key, list);
      }
    }
  }
  return index;
}

export interface InlineSkillsRuntimeBridge {
  setActiveContext(ctx: ExtensionContext | undefined): void;
  /** Returns true when an activation entry corresponds to a live or persisted user message in the active branch. */
  hasMatchingUserMessage(entryId: string, data: ActivationEntryV1): boolean;
  /** Resolve the persisted skill catalog snapshot for a historical messageId, or undefined if none activated. */
  getPersistedCatalogForMessageId(messageId: string): Map<string, SkillRecord> | undefined;
}

export function registerInlineSkillsRuntime(
  pi: ExtensionAPI,
  catalog: SkillCatalog,
  callbacks: {
    onSkillActivated(name: string): void;
    onUserMessageStarted(): void;
  },
): InlineSkillsRuntimeBridge {
  let activeCtx: ExtensionContext | undefined;
  let pendingLiveKey: string | undefined;

  pi.on("message_start", (event, ctx) => {
    activeCtx = ctx;
    const msg = event.message;
    if (msg.role !== "user") return;
    callbacks.onUserMessageStarted();

    const fullText = extractUserMessageText(msg);
    if (!fullText) return;

    const native = parseSkillBlock(fullText);
    const scanText = native ? (native.userMessage ?? "") : fullText;
    if (!hasMentionSigil(scanText)) return;
    const skillsMap = catalog.snapshot();
    const mentions = findMentions(scanText, skillsMap);
    const seen = new Set<string>();
    if (native) seen.add(native.name);

    const uniqueNames: string[] = [];
    for (const mention of mentions) {
      if (!seen.has(mention.name)) {
        seen.add(mention.name);
        uniqueNames.push(mention.name);
      }
    }
    if (uniqueNames.length === 0) return;

    let totalBytes = 0;
    const snapshots: ActivationSkillSnapshot[] = [];
    for (const name of uniqueNames) {
      const rec = skillsMap.get(name);
      if (!rec) continue;
      callbacks.onSkillActivated(name);
      try {
        const raw = readFileSync(rec.location, "utf8");
        const body = stripFrontmatter(raw).trim();
        const bytes = Buffer.byteLength(body, "utf8");
        if (totalBytes + bytes > MAX_INJECT_BYTES) {
          snapshots.push({
            name: rec.name,
            location: rec.location,
            baseDir: rec.baseDir,
            bytes,
            manualOnly: rec.manualOnly,
            status: "omitted",
          });
          if (ctx.hasUI) {
            ctx.ui.notify(
              `Skill "$${rec.name}" (${formatBytes(bytes)}) exceeds inline budget; injecting file reference.`,
              "warning",
            );
          }
        } else {
          totalBytes += bytes;
          snapshots.push({
            name: rec.name,
            location: rec.location,
            baseDir: rec.baseDir,
            bytes,
            manualOnly: rec.manualOnly,
            status: "loaded",
            body,
          });
        }
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        snapshots.push({
          name: rec.name,
          location: rec.location,
          baseDir: rec.baseDir,
          bytes: 0,
          manualOnly: rec.manualOnly,
          status: "unreadable",
          error: errorMessage,
        });
        if (ctx.hasUI) {
          ctx.ui.notify(`Failed to load skill "$${rec.name}": ${errorMessage}`, "error");
        }
      }
    }

    if (snapshots.length === 0) return;
    const entry: ActivationEntryV1 = {
      v: 1,
      messageTimestamp: msg.timestamp,
      textHash: fnv1a(fullText),
      skills: snapshots,
    };
    pendingLiveKey = activationKey(entry.messageTimestamp, entry.textHash);
    pi.appendEntry(ACTIVATION_ENTRY_TYPE, entry);
  });

  pi.on("message_end", (event) => {
    if (event.message.role === "user") {
      pendingLiveKey = undefined;
    }
  });

  pi.on("agent_end", () => {
    pendingLiveKey = undefined;
  });

  pi.on("context", (event, ctx) => {
    activeCtx = ctx;
    const branchActivations = collectBranchActivations(ctx);
    if (branchActivations.size === 0) return;
    const consumedCount = new Map<string, number>();
    let changed = false;

    for (const msg of event.messages) {
      if (msg.role !== "user") continue;
      const fullText = extractUserMessageText(msg);
      const key = activationKey(msg.timestamp, fnv1a(fullText));
      const list = branchActivations.get(key);
      const idx = consumedCount.get(key) ?? 0;
      const activation = list?.[idx];
      if (!activation) continue;
      consumedCount.set(key, idx + 1);

      const injectable = activation.skills.filter((s) => s.status === "loaded" || s.status === "omitted");
      if (injectable.length === 0) continue;
      const prefixBlock = injectable.map(formatSkillXmlBlock).join("\n\n") + "\n\n";

      // Mutate `content` in place on Pi's already-deep-cloned event message so object identity is
      // preserved and Pi keeps mid-conversation system updates in place for prompt-cache stability.
      if (typeof msg.content === "string") {
        (msg as { content: string }).content = `${prefixBlock}${msg.content}`;
      } else if (Array.isArray(msg.content)) {
        const textBlock = msg.content.find((p): p is { type: "text"; text: string } => p.type === "text");
        if (textBlock) {
          textBlock.text = `${prefixBlock}${textBlock.text}`;
        } else {
          msg.content.unshift({ type: "text", text: prefixBlock.trimEnd() });
        }
      }
      changed = true;
    }

    return changed ? { messages: event.messages } : undefined;
  });

  return {
    setActiveContext(ctx) {
      activeCtx = ctx;
      pendingLiveKey = undefined;
    },

    hasMatchingUserMessage(entryId, data) {
      const targetKey = activationKey(data.messageTimestamp, data.textHash);
      if (pendingLiveKey === targetKey) return true;
      if (!activeCtx) return true;

      const branch = activeCtx.sessionManager.getBranch();
      const entryIndex = branch.findIndex((item) => item.id === entryId);
      const startIndex = entryIndex >= 0 ? entryIndex + 1 : 0;
      for (let i = startIndex; i < branch.length; i++) {
        const item = branch[i]!;
        if (item.type === "message" && item.message.role === "user") {
          const text = extractUserMessageText(item.message);
          if (activationKey(item.message.timestamp, fnv1a(text)) === targetKey) {
            return true;
          }
        }
      }
      return false;
    },

    getPersistedCatalogForMessageId(messageId) {
      if (!activeCtx) return undefined;
      const branch = activeCtx.sessionManager.getBranch();
      const msgIndex = branch.findIndex((item) => item.id === messageId && item.type === "message" && item.message.role === "user");
      if (msgIndex < 0) return undefined;
      const msgEntry = branch[msgIndex]!;
      if (msgEntry.type !== "message" || msgEntry.message.role !== "user") return undefined;
      const key = activationKey(msgEntry.message.timestamp, fnv1a(extractUserMessageText(msgEntry.message)));

      for (let i = msgIndex - 1; i >= 0; i--) {
        const item = branch[i]!;
        if (item.type === "custom" && item.customType === ACTIVATION_ENTRY_TYPE && item.data) {
          const data = item.data as ActivationEntryV1;
          if (data.v === 1 && activationKey(data.messageTimestamp, data.textHash) === key) {
            const map = new Map<string, SkillRecord>();
            for (const s of data.skills) {
              map.set(s.name, {
                name: s.name,
                description: "",
                location: s.location,
                baseDir: s.baseDir,
                scope: "project",
                manualOnly: s.manualOnly,
              });
            }
            return map;
          }
        }
      }
      return undefined;
    },
  };
}
