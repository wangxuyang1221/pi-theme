import { prefixMarkdown } from "../../../shared/ui/markdown-prefix.js";

/** Codex CLI v0.172.0 user prompt prefix (`› `, history_cell/messages.rs:288). */
export function formatCodexUserMarkdown(markdown: string): string {
  return prefixMarkdown(markdown, { prefix: "› ", blockMode: "separate-line" });
}

/** Codex CLI v0.172.0 assistant message prefix (`• `, history_cell/messages.rs:542). */
export function formatCodexAssistantMarkdown(markdown: string): string {
  return prefixMarkdown(markdown, { prefix: "• ", blockMode: "omit-prefix" });
}

/**
 * Codex CLI v0.172.0 reasoning summary style (history_cell/messages.rs:448-477):
 * native dim italic markdown prefixed with `• `, without blockquote left rails.
 */
export function formatThinkingBlocks(markdown: string): string {
  return prefixMarkdown(markdown, { prefix: "• ", blockMode: "omit-prefix" });
}

export function formatCodexMarkdown(markdown: string, context: { messageType: string }): string {
  if (context.messageType === "user") return formatCodexUserMarkdown(markdown);
  if (context.messageType === "assistant") return formatCodexAssistantMarkdown(markdown);
  if (context.messageType === "assistant-thinking") return formatThinkingBlocks(markdown);
  return markdown;
}
