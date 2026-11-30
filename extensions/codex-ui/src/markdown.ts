const BLOCK_SYNTAX_START = /^(?: {4}|\t|[ \t]*(?:#{1,6}(?:[ \t]|$)|>|`{3,}|~{3,}|[-+*][ \t]+|\d{1,9}[.)][ \t]+|\|))/u;
const SETEXT_HEADING = /^[^\r\n]+\r?\n[ \t]*(?:=+|-+)[ \t]*(?:\r?\n|$)/u;
const THEMATIC_BREAK = /^([ \t]*)([-*_])(?:[ \t]*\2){2,}[ \t]*$/u;
const TABLE_DELIMITER_LINE = /^[^\r\n]+\r?\n[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*(?:\r?\n|$)/u;
const LINK_REFERENCE_DEFINITION = /^ {0,3}\[(?:\\[\s\S]|[^\\\]])+\]:[ \t]*(?:\r?\n[ \t]*)?(?:<[^<>\r\n]*>|\S+)/u;

function leadingIndent(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 3;
    else break;
  }
  return width;
}

function startsWithMarkdownBlock(text: string): boolean {
  if (
    BLOCK_SYNTAX_START.test(text)
    || SETEXT_HEADING.test(text)
    || TABLE_DELIMITER_LINE.test(text)
    || LINK_REFERENCE_DEFINITION.test(text)
  ) {
    return true;
  }
  const firstLine = text.split(/\r?\n/u, 1)[0] ?? "";
  return leadingIndent(firstLine) >= 4 || THEMATIC_BREAK.test(firstLine);
}

const LEADING_BLANK_LINES = /^(?:[ \t]*\r?\n)+/u;

/** Codex CLI v0.172.0 user prompt prefix (`› `, history_cell/messages.rs:288). */
export function formatCodexUserMarkdown(markdown: string): string {
  if (!markdown.trim()) return markdown;
  const trimmedStart = markdown.replace(LEADING_BLANK_LINES, "");
  if (trimmedStart.startsWith("› ") || trimmedStart.startsWith("›\n")) return markdown;
  if (startsWithMarkdownBlock(trimmedStart)) {
    return `›\n\n${trimmedStart}`;
  }
  return `› ${trimmedStart}`;
}

/** Codex CLI v0.172.0 assistant message prefix (`• `, history_cell/messages.rs:542). */
export function formatCodexAssistantMarkdown(markdown: string): string {
  if (!markdown.trim()) return markdown;
  const trimmedStart = markdown.replace(LEADING_BLANK_LINES, "");
  if (trimmedStart.startsWith("• ") || trimmedStart.startsWith("•\n")) return markdown;
  if (startsWithMarkdownBlock(trimmedStart)) {
    return trimmedStart;
  }
  return `• ${trimmedStart}`;
}

/**
 * Codex CLI v0.172.0 reasoning summary style (history_cell/messages.rs:448-477):
 * native dim italic markdown prefixed with `• `, without blockquote left rails.
 */
export function formatThinkingBlocks(markdown: string): string {
  if (!markdown.trim()) return markdown;
  const trimmedStart = markdown.replace(LEADING_BLANK_LINES, "");
  if (trimmedStart.startsWith("• ") || trimmedStart.startsWith("•\n")) return markdown;
  if (startsWithMarkdownBlock(trimmedStart)) {
    return trimmedStart;
  }
  return `• ${trimmedStart}`;
}

export function formatCodexMarkdown(markdown: string, context: { messageType: string }): string {
  if (context.messageType === "user") return formatCodexUserMarkdown(markdown);
  if (context.messageType === "assistant") return formatCodexAssistantMarkdown(markdown);
  if (context.messageType === "assistant-thinking") return formatThinkingBlocks(markdown);
  return markdown;
}
