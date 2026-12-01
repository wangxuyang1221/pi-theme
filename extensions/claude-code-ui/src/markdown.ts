import { prefixMarkdown, stripLeadingBlankLines } from "../../../shared/ui/markdown-prefix.js";

function formatClaudeUserMarkdown(markdown: string): string {
  return prefixMarkdown(markdown, { prefix: "❯ ", blockMode: "separate-line" });
}

function formatClaudeAssistantMarkdown(markdown: string): string {
  return prefixMarkdown(markdown, { prefix: "● ", blockMode: "omit-prefix" });
}

function formatClaudeThinkingMarkdown(markdown: string): string {
  if (!markdown.trim()) return markdown;
  return `∴ Thinking…\n\n${stripLeadingBlankLines(markdown)}`;
}

export function formatMarkdown(markdown: string, context: { messageType: string }): string {
  if (context.messageType === "user") return formatClaudeUserMarkdown(markdown);
  if (context.messageType === "assistant") return formatClaudeAssistantMarkdown(markdown);
  if (context.messageType === "assistant-thinking") return formatClaudeThinkingMarkdown(markdown);
  return markdown;
}
