import { hyperlink, type MarkdownTheme } from "@earendil-works/pi-tui";
import {
  placeKey,
  type Hit,
  type MarkdownListItemToken,
  type MarkdownTableCellToken,
  type MarkdownToken,
  type Reference,
} from "./model.js";

const EXTERNAL_SCHEME_RE = /^(?:https?|mailto):/i;

export interface LeafRange {
  readonly start: number;
  readonly end: number;
  readonly url: string;
}

export interface DecorationLinks {
  /** Auto-recognized plain/code leaf spans mapped to their target OSC 8 URLs. */
  readonly auto: WeakMap<MarkdownToken, readonly LeafRange[]>;
  /**
   * Local Markdown link href routing table:
   * - non-empty string: emit clickable OSC 8 hyperlink with this URL
   * - empty string `""`: keep Pi link formatting non-clickable (pending/streaming/CLI-only-regular/NO_COLOR)
   * - `undefined`: invalid/missing/unsafe local link (render as unlinked text)
   */
  readonly local: ReadonlyMap<string, string | undefined>;
}

function refKey(ref: Reference): string {
  return `${ref.origin}\0${ref.raw}\0${ref.path}\0${placeKey(ref.place)}`;
}

/**
 * Align references parsed from the original un-trimmed Markdown body with hits parsed from
 * Pi's displayed token tree. Groups with mismatched occurrence counts are conservatively skipped
 * so transformed/synthetic constructs (e.g. trimmed leading-indent code or Mermaid diagrams)
 * never acquire spurious file links.
 */
export function pairSourceAndDisplay(
  source: readonly Reference[],
  displayed: readonly Hit[],
): readonly Hit[] {
  const sourceCounts = new Map<string, number>();
  for (const ref of source) {
    const key = refKey(ref);
    sourceCounts.set(key, (sourceCounts.get(key) ?? 0) + 1);
  }

  const displayCounts = new Map<string, number>();
  for (const hit of displayed) {
    const key = refKey(hit.ref);
    displayCounts.set(key, (displayCounts.get(key) ?? 0) + 1);
  }

  const paired: Hit[] = [];
  for (const hit of displayed) {
    const key = refKey(hit.ref);
    const sCount = sourceCounts.get(key) ?? 0;
    const dCount = displayCounts.get(key) ?? 0;
    if (sCount > 0 && sCount === dCount) {
      paired.push(hit);
    }
  }
  return paired;
}

function applyLeafRanges(text: string, ranges: readonly LeafRange[]): string {
  if (ranges.length === 0) return text;
  const sorted = [...ranges].sort((a, b) => b.start - a.start);
  let out = text;
  let lastStart = out.length;
  for (const range of sorted) {
    if (range.start < 0 || range.end > lastStart || range.start >= range.end) continue;
    const slice = out.slice(range.start, range.end);
    out = out.slice(0, range.start) + hyperlink(slice, range.url) + out.slice(range.end);
    lastStart = range.start;
  }
  return out;
}

function decorateTokenNode(token: MarkdownToken, links: DecorationLinks): MarkdownToken {
  if (token.type === "text" && (!Array.isArray(token.tokens) || token.tokens.length === 0)) {
    const ranges = links.auto.get(token);
    if (!ranges || ranges.length === 0 || typeof token.text !== "string") return token;
    const decoratedText = applyLeafRanges(token.text, ranges);
    return decoratedText === token.text ? token : { ...token, text: decoratedText };
  }

  if (token.type === "codespan") {
    const ranges = links.auto.get(token);
    if (!ranges || ranges.length === 0 || typeof token.text !== "string") return token;
    const decoratedText = applyLeafRanges(token.text, ranges);
    return decoratedText === token.text ? token : { ...token, text: decoratedText };
  }

  // Never mutate link labels or code/html/image/latex blocks.
  if (token.type === "link" || token.type === "code" || token.type === "html" || token.type === "image") {
    return token;
  }

  let changed = false;
  let nextTokens = token.tokens;
  if (Array.isArray(token.tokens)) {
    const mapped = token.tokens.map((child) => {
      const next = decorateTokenNode(child, links);
      if (next !== child) changed = true;
      return next;
    });
    if (changed) nextTokens = mapped;
  }

  let nextItems = token.items;
  if (token.type === "list" && Array.isArray(token.items)) {
    let itemsChanged = false;
    const mappedItems = token.items.map((item): MarkdownListItemToken => {
      if (!Array.isArray(item.tokens)) return item;
      let itemChanged = false;
      const mappedChildren = item.tokens.map((child: MarkdownToken) => {
        const next = decorateTokenNode(child, links);
        if (next !== child) itemChanged = true;
        return next;
      });
      if (!itemChanged) return item;
      itemsChanged = true;
      return { ...item, tokens: mappedChildren };
    });
    if (itemsChanged) {
      changed = true;
      nextItems = mappedItems;
    }
  }

  let nextHeader = token.header;
  let nextRows = token.rows;
  if (token.type === "table") {
    if (Array.isArray(token.header)) {
      let headerChanged = false;
      const mappedHeader = token.header.map((cell: MarkdownTableCellToken): MarkdownTableCellToken => {
        if (!Array.isArray(cell.tokens)) return cell;
        let cellChanged = false;
        const mappedChildren = cell.tokens.map((child: MarkdownToken) => {
          const next = decorateTokenNode(child, links);
          if (next !== child) cellChanged = true;
          return next;
        });
        if (!cellChanged) return cell;
        headerChanged = true;
        return { ...cell, tokens: mappedChildren };
      });
      if (headerChanged) {
        changed = true;
        nextHeader = mappedHeader;
      }
    }
    if (Array.isArray(token.rows)) {
      let rowsChanged = false;
      const mappedRows = token.rows.map((row) => {
        let rowChanged = false;
        const mappedRow = row.map((cell: MarkdownTableCellToken): MarkdownTableCellToken => {
          if (!Array.isArray(cell.tokens)) return cell;
          let cellChanged = false;
          const mappedChildren = cell.tokens.map((child: MarkdownToken) => {
            const next = decorateTokenNode(child, links);
            if (next !== child) cellChanged = true;
            return next;
          });
          if (!cellChanged) return cell;
          rowChanged = true;
          return { ...cell, tokens: mappedChildren };
        });
        if (rowChanged) {
          rowsChanged = true;
          return mappedRow;
        }
        return row;
      });
      if (rowsChanged) {
        changed = true;
        nextRows = mappedRows;
      }
    }
  }

  if (!changed) return token;
  return {
    ...token,
    ...(nextTokens !== token.tokens ? { tokens: nextTokens } : {}),
    ...(nextItems !== token.items ? { items: nextItems } : {}),
    ...(nextHeader !== token.header ? { header: nextHeader } : {}),
    ...(nextRows !== token.rows ? { rows: nextRows } : {}),
  };
}

/**
 * Produce a shallow structural copy of a top-level Markdown block token with OSC 8 hyperlinks
 * applied to matched plain/code leaves, without mutating Pi's cached token tree.
 */
export function decorateBlock(block: MarkdownToken, links: DecorationLinks): MarkdownToken {
  return decorateTokenNode(block, links);
}

/**
 * Build a `MarkdownTheme["resolveLink"]` function that:
 * - delegates external `http:`, `https:`, `mailto:` links unchanged to the host resolver
 * - routes all local links strictly through `links.local`, never falling back to Pi's permissive `resolveLinkUrl`
 */
export function createLinkResolver(
  links: DecorationLinks,
  previous: MarkdownTheme["resolveLink"],
): NonNullable<MarkdownTheme["resolveLink"]> {
  return (href: string): string | undefined => {
    const trimmed = href.trim();
    if (EXTERNAL_SCHEME_RE.test(trimmed)) {
      return previous ? previous(href) : href;
    }
    if (links.local.has(href)) {
      return links.local.get(href);
    }
    if (links.local.has(trimmed)) {
      return links.local.get(trimmed);
    }
    return undefined;
  };
}
