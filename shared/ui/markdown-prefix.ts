const BLOCK_SYNTAX_START = /^(?: {4}|\t|[ \t]*(?:#{1,6}(?:[ \t]|$)|>|`{3,}|~{3,}|[-+*][ \t]+|\d{1,9}[.)][ \t]+|\|))/u;
const SETEXT_HEADING = /^[^\r\n]+\r?\n[ \t]*(?:=+|-+)[ \t]*(?:\r?\n|$)/u;
const THEMATIC_BREAK = /^([ \t]*)([-*_])(?:[ \t]*\2){2,}[ \t]*$/u;
const TABLE_DELIMITER_LINE = /^[^\r\n]+\r?\n[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*(?:\r?\n|$)/u;
const LINK_REFERENCE_DEFINITION = /^ {0,3}\[(?:\\[\s\S]|[^\\\]])+\]:[ \t]*(?:\r?\n[ \t]*)?(?:<[^<>\r\n]*>|\S+)/u;
const UNICODE_WS_CHAR = /^\s$/u;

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
    const c = line.charCodeAt(i);
    if (c === 0x20) width += 1;
    else if (c === 0x09) width += 3;
    else break;
  }
  return width;
}

function sliceFirstTwoLines(text: string, nl1: number): string {
  if (nl1 === -1) return text;
  const nl2 = text.indexOf("\n", nl1 + 1);
  return nl2 === -1 ? text : text.slice(0, nl2 + 1);
}

/** Return true when prepending an inline marker would break CommonMark block or reference syntax. */
export function startsWithMarkdownBlock(text: string): boolean {
  const len = text.length;
  if (len === 0) return false;

  // Tab at column 0 always triggers BLOCK_SYNTAX_START.
  if (text.charCodeAt(0) === 0x09) return true;

  const nl1 = text.indexOf("\n");
  const firstLineEnd = nl1 === -1
    ? len
    : (nl1 > 0 && text.charCodeAt(nl1 - 1) === 0x0d ? nl1 - 1 : nl1);

  let indent = 0;
  let pos = 0;
  let hasTabBeforeContent = false;
  while (pos < firstLineEnd) {
    const c = text.charCodeAt(pos);
    if (c === 0x20) {
      indent += 1;
      pos++;
    } else if (c === 0x09) {
      indent += 3;
      hasTabBeforeContent = true;
      pos++;
    } else {
      break;
    }
  }
  if (indent >= 4) return true;

  let head: string | undefined;
  if (pos < firstLineEnd) {
    const c0 = text.charCodeAt(pos);
    if (
      c0 === 0x23 // #
      || c0 === 0x3e // >
      || c0 === 0x60 // `
      || c0 === 0x7e // ~
      || c0 === 0x2d // -
      || c0 === 0x2b // +
      || c0 === 0x2a // *
      || c0 === 0x7c // |
      || (c0 >= 0x30 && c0 <= 0x39) // 0-9
    ) {
      head = sliceFirstTwoLines(text, nl1);
      if (BLOCK_SYNTAX_START.test(head)) return true;
    }
    if (c0 === 0x5b && !hasTabBeforeContent && pos <= 3) {
      if (LINK_REFERENCE_DEFINITION.test(text)) return true;
    }
    if (c0 === 0x2d || c0 === 0x2a || c0 === 0x5f) {
      const firstLine = nl1 === -1 ? text : text.slice(0, firstLineEnd);
      if (THEMATIC_BREAK.test(firstLine)) return true;
    }
  }

  if (nl1 !== -1) {
    let p2 = nl1 + 1;
    while (p2 < len) {
      const c = text.charCodeAt(p2);
      if (c === 0x20 || c === 0x09) p2++;
      else break;
    }
    if (p2 < len) {
      const c2 = text.charCodeAt(p2);
      if (c2 === 0x3d || c2 === 0x2d || c2 === 0x7c || c2 === 0x3a) {
        if (head === undefined) head = sliceFirstTwoLines(text, nl1);
        if (SETEXT_HEADING.test(head) || TABLE_DELIMITER_LINE.test(head)) return true;
      }
    }
  }

  return false;
}

/** Remove leading whitespace-only blank lines without stripping indentation from the first content line. */
export function stripLeadingBlankLines(markdown: string): string {
  const len = markdown.length;
  if (len === 0) return markdown;
  const first = markdown.charCodeAt(0);
  if (first !== 0x20 && first !== 0x09 && first !== 0x0d && first !== 0x0a) {
    return markdown;
  }

  let lineStart = 0;
  let i = 0;
  while (i < len) {
    const c = markdown.charCodeAt(i);
    if (c === 0x20 || c === 0x09) {
      i++;
      continue;
    }
    if (c === 0x0a) {
      i++;
      lineStart = i;
      continue;
    }
    if (c === 0x0d && i + 1 < len && markdown.charCodeAt(i + 1) === 0x0a) {
      i += 2;
      lineStart = i;
      continue;
    }
    break;
  }
  return lineStart === 0 ? markdown : markdown.slice(lineStart);
}

function hasNonWhitespace(text: string): boolean {
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c > 0x20 && c < 0x7f) return true;
    if (c === 0x20 || (c >= 0x09 && c <= 0x0d)) continue;
    if (c < 0x7f) return true;
    if (!UNICODE_WS_CHAR.test(text[i]!)) return true;
  }
  return false;
}

/** Prepend a visual marker to Markdown while preserving leading block constructs and link definitions. */
export function prefixMarkdown(markdown: string, options: PrefixMarkdownOptions): string {
  if (markdown.length === 0) return markdown;
  const trimmedStart = stripLeadingBlankLines(markdown);
  if (!hasNonWhitespace(trimmedStart)) return markdown;
  const marker = options.prefix.trimEnd();
  if (
    trimmedStart.startsWith(options.prefix)
    || (trimmedStart.startsWith(marker)
      && (trimmedStart.charCodeAt(marker.length) === 0x0a
        || (trimmedStart.charCodeAt(marker.length) === 0x0d
          && trimmedStart.charCodeAt(marker.length + 1) === 0x0a)))
  ) {
    return markdown;
  }
  if (startsWithMarkdownBlock(trimmedStart)) {
    return options.blockMode === "separate-line" ? `${marker}\n\n${trimmedStart}` : trimmedStart;
  }
  return `${options.prefix}${trimmedStart}`;
}
