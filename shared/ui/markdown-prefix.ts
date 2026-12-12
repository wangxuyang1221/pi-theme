const BLOCK_SYNTAX_START = /^(?: {4}|\t|[ \t]*(?:#{1,6}(?:[ \t]|$)|>|`{3,}|~{3,}|[-+*][ \t]+|\d{1,9}[.)][ \t]+|\|))/u;
const SETEXT_HEADING = /^[^\r\n]+\r?\n[ \t]*(?:=+|-+)[ \t]*(?:\r?\n|$)/u;
const THEMATIC_BREAK = /^([ \t]*)([-*_])(?:[ \t]*\2){2,}[ \t]*$/u;
const TABLE_DELIMITER_LINE = /^[^\r\n]+\r?\n[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*(?:\r?\n|$)/u;
const LINK_REFERENCE_DEFINITION = /^ {0,3}\[(?:\\[\s\S]|[^\\\]])+\]:[ \t]*(?:\r?\n[ \t]*)?(?:<[^<>\r\n]*>|\S+)/u;
const LEADING_BLANK_LINES = /^(?:[ \t]*\r?\n)+/u;

export interface PrefixMarkdownOptions {
  /** Leading marker and trailing space prepended to plain paragraphs (for example, `› ` or `● `). */
  prefix: string;
  /** How to place the prefix when the message begins with block-level Markdown syntax. */
  blockMode: "separate-line" | "omit-prefix";
}

/** Measure leading indentation using Pi's 3-column tab width. */
export function leadingIndent(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 3;
    else break;
  }
  return width;
}

/** Return true when prepending an inline marker would break CommonMark block or reference syntax. */
export function startsWithMarkdownBlock(text: string): boolean {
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

/** Remove leading whitespace-only blank lines without stripping indentation from the first content line. */
export function stripLeadingBlankLines(markdown: string): string {
  return markdown.replace(LEADING_BLANK_LINES, "");
}

/** Prepend a visual marker to Markdown while preserving leading block constructs and link definitions. */
export function prefixMarkdown(markdown: string, options: PrefixMarkdownOptions): string {
  if (!markdown.trim()) return markdown;
  const trimmedStart = stripLeadingBlankLines(markdown);
  const marker = options.prefix.trimEnd();
  if (
    trimmedStart.startsWith(options.prefix)
    || trimmedStart.startsWith(`${marker}\n`)
    || trimmedStart.startsWith(`${marker}\r\n`)
  ) {
    return markdown;
  }
  if (startsWithMarkdownBlock(trimmedStart)) {
    return options.blockMode === "separate-line" ? `${marker}\n\n${trimmedStart}` : trimmedStart;
  }
  return `${options.prefix}${trimmedStart}`;
}
