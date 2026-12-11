import { prefixMarkdown } from "../../../shared/ui/markdown-prefix.js";

/** User messages echo the composer's rising `▴` prompt glyph. */
export function formatAntigravityMarkdown(markdown: string, context: { messageType: string }): string {
  if (context.messageType === "user") return prefixMarkdown(markdown, { prefix: "▴ ", blockMode: "separate-line" });
  if (context.messageType === "assistant") return prefixMarkdown(markdown, { prefix: "✦ ", blockMode: "omit-prefix" });
  if (context.messageType === "assistant-thinking") return prefixMarkdown(markdown, { prefix: "✧ ", blockMode: "omit-prefix" });
  return markdown;
}
