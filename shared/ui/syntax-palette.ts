import { types } from "node:util";
import { highlightCode, Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { isNoColor } from "./tool-preview-lines.js";

const SYNTAX_TOKENS: readonly ThemeColor[] = [
  "text",
  "muted",
  "syntaxComment",
  "syntaxKeyword",
  "syntaxFunction",
  "syntaxVariable",
  "syntaxString",
  "syntaxNumber",
  "syntaxType",
  "syntaxOperator",
  "syntaxPunctuation",
  "toolDiffAdded",
  "toolDiffRemoved",
  "mdCodeBlock",
];

const MAX_INTERNED_SIGNATURES = 4096;
const MAX_CACHED_HIGHLIGHT_LINE_CHARS = 512;
const MAX_LINE_CACHE_ENTRIES = 4096;
const MAX_LINE_CACHE_BYTES = 512 * 1024;
const MAX_LINE_SCOPES = 24;
const MAX_BLOCK_CODE_CHARS = 32 * 1024;
const MAX_BLOCK_CACHE_ENTRIES = 64;
const MAX_BLOCK_CACHE_BYTES = 512 * 1024;
const MAX_BLOCK_VARIANTS_PER_ARRAY = 4;

const HAS_THEME_CTOR = typeof Theme === "function";
const THEME_PROTO = HAS_THEME_CTOR ? Theme.prototype : undefined;
const PROTO_FG = THEME_PROTO?.fg;
const PROTO_BG = THEME_PROTO?.bg;
const PROTO_BOLD = THEME_PROTO?.bold;
const PROTO_GET_FG = THEME_PROTO?.getFgAnsi;
const PROTO_GET_BG = THEME_PROTO?.getBgAnsi;
const PROTO_GET_COLOR_MODE = THEME_PROTO?.getColorMode;

// Pi loads non-eager highlight.js grammars asynchronously via loadAllHighlightLanguages().
// Once SQL highlights differently from the plain mdCodeBlock fallback, all grammars are loaded.
let allHighlightGrammarsLoaded = false;
// Defer re-probing within the same synchronous JS turn; async grammar loading always crosses a microtask boundary.
let eagerEpochCheckedThisTurn = false;

const syntaxIdByToken = new WeakMap<object, string>();
const syntaxIdByPayload = new Map<string, string>();
const verifiedFrozenColors = new WeakSet<object>();
let lastVerifiedColors: object | undefined;
let nextSyntaxId = 0;

interface HighlightScopeBucket {
  readonly entries: Map<string, string>;
  bytes: number;
}

const lineHighlightScopes = new Map<string, HighlightScopeBucket>();
let lineHighlightEntries = 0;
let lineHighlightBytes = 0;
let lastLineScopeKey: string | undefined;
let lastLineScopeBucket: HighlightScopeBucket | undefined;

interface HighlightBlockEntry {
  readonly lines: readonly string[];
  readonly bytes: number;
}

const blockHighlightCache = new Map<string, HighlightBlockEntry>();
let blockHighlightBytes = 0;
const blockHighlightByLinesRef = new WeakMap<readonly string[], Map<string, readonly string[]>>();

export function hasOwnThemeMethodOverride(theme: Theme): boolean {
  return (
    Object.hasOwn(theme, "fg")
    || Object.hasOwn(theme, "getFgAnsi")
    || Object.hasOwn(theme, "getBgAnsi")
    || Object.hasOwn(theme, "bold")
    || Object.hasOwn(theme, "getColorMode")
  );
}

/**
 * Return true only for unmodified host `Theme` instances whose static token maps
 * (`fgAnsi`, `bgAnsi`, `dimTokens`, `mode`, `name`) are immutable after construction.
 * Mutable proxies, plain-object stubs, and monkey-patched themes return false so
 * callers probe live on every lookup.
 */
export function canMemoizeTheme(theme: Theme): boolean {
  return (
    theme !== null
    && typeof theme === "object"
    && HAS_THEME_CTOR
    && !types.isProxy(theme)
    && theme instanceof Theme
    && Object.getPrototypeOf(theme) === THEME_PROTO
    && !hasOwnThemeMethodOverride(theme)
  );
}

/**
 * Return the underlying frozen `Theme.colors` identity object for unmodified host `Theme`
 * instances AND Pi's unmodified global `theme` Proxy (whose `colors` getter automatically
 * switches identity whenever `setThemeInstance()` installs a new Theme).
 * Returns `undefined` for mutable proxies with custom method traps, plain-object stubs,
 * or monkey-patched themes so callers probe live.
 */
export function getThemeMemoToken(theme: Theme): object | undefined {
  if (!theme || typeof theme !== "object" || !HAS_THEME_CTOR) return undefined;
  const colors = (theme as { colors?: unknown }).colors;
  if (colors === null || typeof colors !== "object") return undefined;
  if (
    theme.constructor !== Theme
    || theme.fg !== PROTO_FG
    || theme.bg !== PROTO_BG
    || theme.bold !== PROTO_BOLD
    || theme.getFgAnsi !== PROTO_GET_FG
    || theme.getBgAnsi !== PROTO_GET_BG
    || theme.getColorMode !== PROTO_GET_COLOR_MODE
  ) {
    return undefined;
  }
  if (colors === lastVerifiedColors) return colors;
  if (verifiedFrozenColors.has(colors)) {
    lastVerifiedColors = colors;
    return colors;
  }
  if (!Object.isFrozen(colors)) return undefined;
  verifiedFrozenColors.add(colors);
  lastVerifiedColors = colors;
  return colors;
}

/**
 * Ultra-fast steady-frame check confirming `theme` still resolves to the exact same
 * previously verified immutable `Theme` token (`lastToken`) without re-probing all
 * 7 prototype methods across Pi's global `theme` Proxy.
 */
export function matchesThemeMemoToken(
  theme: Theme,
  lastTheme: Theme | undefined,
  lastToken: object | undefined,
): boolean {
  return (
    lastToken !== undefined
    && theme === lastTheme
    && (theme as { colors?: unknown }).colors === lastToken
    && theme.fg === PROTO_FG
  );
}

/** Return the lazy highlight.js grammar epoch (`"eager"` before deferred languages load, `"full"` once loaded). */
export function getHighlightGrammarEpoch(theme: Theme): "eager" | "full" {
  if (allHighlightGrammarsLoaded) return "full";
  if (eagerEpochCheckedThisTurn) return "eager";
  try {
    const sample = "SELECT 1;";
    if (highlightCode(sample, "sql")[0] !== theme.fg("mdCodeBlock", sample)) {
      allHighlightGrammarsLoaded = true;
      return "full";
    }
    eagerEpochCheckedThisTurn = true;
    queueMicrotask(() => {
      eagerEpochCheckedThisTurn = false;
    });
  } catch {
    // Stay in eager epoch if highlighting fails in a custom host stub.
  }
  return "eager";
}

function internSyntaxPayload(payload: string): string {
  let id = syntaxIdByPayload.get(payload);
  if (id === undefined) {
    if (syntaxIdByPayload.size >= MAX_INTERNED_SIGNATURES) {
      syntaxIdByPayload.clear();
    }
    id = `s${nextSyntaxId++}`;
    syntaxIdByPayload.set(payload, id);
  }
  return id;
}

function computeStaticSyntaxPayload(theme: Theme): string {
  let payload = theme.fg(SYNTAX_TOKENS[0]!, "x");
  for (let i = 1; i < SYNTAX_TOKENS.length; i++) {
    payload += `\0${theme.fg(SYNTAX_TOKENS[i]!, "x")}`;
  }
  return payload;
}

export function getEditSyntaxFingerprint(theme: Theme): string {
  // Match the foregrounds used by Pi's buildCliHighlightTheme and highlightCode fallback,
  // plus the lazy grammar-load epoch so caches invalidate when deferred languages finish loading.
  const token = getThemeMemoToken(theme);
  let id = token !== undefined ? syntaxIdByToken.get(token) : undefined;
  if (id === undefined) {
    id = internSyntaxPayload(computeStaticSyntaxPayload(theme));
    if (token !== undefined) syntaxIdByToken.set(token, id);
  }
  return `${id}:${getHighlightGrammarEpoch(theme)}`;
}

function getOrCreateLineScopeBucket(scopeKey: string): HighlightScopeBucket {
  if (scopeKey === lastLineScopeKey && lastLineScopeBucket !== undefined) {
    return lastLineScopeBucket;
  }
  let bucket = lineHighlightScopes.get(scopeKey);
  if (bucket !== undefined) {
    if (lineHighlightScopes.size > 1) {
      lineHighlightScopes.delete(scopeKey);
      lineHighlightScopes.set(scopeKey, bucket);
    }
    lastLineScopeKey = scopeKey;
    lastLineScopeBucket = bucket;
    return bucket;
  }
  while (lineHighlightScopes.size >= MAX_LINE_SCOPES) {
    const oldestKey = lineHighlightScopes.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestBucket = lineHighlightScopes.get(oldestKey)!;
    lineHighlightScopes.delete(oldestKey);
    lineHighlightEntries -= oldestBucket.entries.size;
    lineHighlightBytes -= oldestBucket.bytes;
    if (lastLineScopeKey === oldestKey) {
      lastLineScopeKey = undefined;
      lastLineScopeBucket = undefined;
    }
  }
  bucket = { entries: new Map(), bytes: 0 };
  lineHighlightScopes.set(scopeKey, bucket);
  lastLineScopeKey = scopeKey;
  lastLineScopeBucket = bucket;
  return bucket;
}

function evictLineHighlightEntries(incomingBytes: number, activeBucket: HighlightScopeBucket): void {
  while (
    lineHighlightEntries >= MAX_LINE_CACHE_ENTRIES
    || lineHighlightBytes + incomingBytes > MAX_LINE_CACHE_BYTES
  ) {
    const oldestScopeKey = lineHighlightScopes.keys().next().value;
    if (oldestScopeKey === undefined) break;
    const oldestBucket = lineHighlightScopes.get(oldestScopeKey)!;
    const oldestLine = oldestBucket.entries.keys().next().value;
    if (oldestLine === undefined) {
      if (oldestBucket === activeBucket) break;
      lineHighlightScopes.delete(oldestScopeKey);
      if (lastLineScopeKey === oldestScopeKey) {
        lastLineScopeKey = undefined;
        lastLineScopeBucket = undefined;
      }
      continue;
    }
    const oldestValue = oldestBucket.entries.get(oldestLine)!;
    const removedBytes = (oldestLine.length + oldestValue.length) * 2 + 64;
    oldestBucket.entries.delete(oldestLine);
    oldestBucket.bytes = Math.max(0, oldestBucket.bytes - removedBytes);
    lineHighlightEntries--;
    lineHighlightBytes = Math.max(0, lineHighlightBytes - removedBytes);
    if (oldestBucket.entries.size === 0 && oldestBucket !== activeBucket) {
      lineHighlightScopes.delete(oldestScopeKey);
      if (lastLineScopeKey === oldestScopeKey) {
        lastLineScopeKey = undefined;
        lastLineScopeBucket = undefined;
      }
    }
  }
}

function highlightWithBucket(line: string, language: string, bucket: HighlightScopeBucket): string {
  if (line.length > MAX_CACHED_HIGHLIGHT_LINE_CHARS) {
    return highlightCode(line, language)[0] ?? line;
  }
  const hit = bucket.entries.get(line);
  if (hit !== undefined) return hit;
  const highlighted = highlightCode(line, language)[0] ?? line;
  const entryBytes = (line.length + highlighted.length) * 2 + 64;
  if (entryBytes <= MAX_LINE_CACHE_BYTES) {
    evictLineHighlightEntries(entryBytes, bucket);
    bucket.entries.set(line, highlighted);
    bucket.bytes += entryBytes;
    lineHighlightEntries++;
    lineHighlightBytes += entryBytes;
  }
  return highlighted;
}

/**
 * Create a line highlighter bound to a `(syntaxFp, noColor, language)` scope so callers
 * highlighting many lines of one file resolve the LRU bucket once outside the loop.
 */
export function createLineHighlighter(
  language: string,
  theme: Theme,
  syntaxFingerprint?: string,
): (line: string) => string {
  const memoToken = getThemeMemoToken(theme);
  if (memoToken === undefined) {
    return (line) => highlightCode(line, language)[0] ?? line;
  }
  const fp = syntaxFingerprint ?? getEditSyntaxFingerprint(theme);
  const scopeKey = `${fp}\0${isNoColor() ? "1" : "0"}\0${language}`;
  const bucket = getOrCreateLineScopeBucket(scopeKey);
  return (line) => highlightWithBucket(line, language, bucket);
}

/**
 * Cross-component bounded LRU single-line syntax highlighter keyed by
 * `(syntaxFingerprint, noColor, language, line)`.
 * Bypasses the global LRU for custom stub or monkey-patched themes.
 */
export function highlightLineCached(
  line: string,
  language: string,
  theme: Theme,
  syntaxFingerprint?: string,
): string {
  if (line.length > MAX_CACHED_HIGHLIGHT_LINE_CHARS || getThemeMemoToken(theme) === undefined) {
    return highlightCode(line, language)[0] ?? line;
  }
  const fp = syntaxFingerprint ?? getEditSyntaxFingerprint(theme);
  const scopeKey = `${fp}\0${isNoColor() ? "1" : "0"}\0${language}`;
  const bucket = getOrCreateLineScopeBucket(scopeKey);
  return highlightWithBucket(line, language, bucket);
}

/**
 * Bounded cross-component LRU multi-line code-block highlighter (for JSON, scripts, etc.)
 * with O(1) array-reference fast lookup across resizes and dark/light theme switches.
 */
export function highlightCodeBlockCached(
  lines: readonly string[],
  language: string,
  theme: Theme,
  syntaxFingerprint?: string,
): readonly string[] {
  if (lines.length === 0) return lines;
  if (getThemeMemoToken(theme) === undefined) {
    return highlightCode(lines.join("\n"), language);
  }
  const fp = syntaxFingerprint ?? getEditSyntaxFingerprint(theme);
  const scopeKey = `${fp}\0${isNoColor() ? "1" : "0"}\0${language}`;

  let byScope = blockHighlightByLinesRef.get(lines);
  const refHit = byScope?.get(scopeKey);
  if (refHit !== undefined) return refHit;

  const code = lines.join("\n");
  if (code.length > MAX_BLOCK_CODE_CHARS) {
    return highlightCode(code, language);
  }
  const cacheKey = `${scopeKey}\0${code}`;
  const cached = blockHighlightCache.get(cacheKey);
  let result: readonly string[];
  if (cached !== undefined) {
    if (blockHighlightCache.size > 1) {
      blockHighlightCache.delete(cacheKey);
      blockHighlightCache.set(cacheKey, cached);
    }
    result = cached.lines;
  } else {
    result = highlightCode(code, language);
    let outBytes = cacheKey.length * 2 + 128;
    for (let i = 0; i < result.length; i++) {
      outBytes += result[i]!.length * 2 + 32;
    }
    if (outBytes <= MAX_BLOCK_CACHE_BYTES) {
      while (
        blockHighlightCache.size >= MAX_BLOCK_CACHE_ENTRIES
        || blockHighlightBytes + outBytes > MAX_BLOCK_CACHE_BYTES
      ) {
        const oldestKey = blockHighlightCache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = blockHighlightCache.get(oldestKey)!;
        blockHighlightCache.delete(oldestKey);
        blockHighlightBytes = Math.max(0, blockHighlightBytes - oldest.bytes);
      }
      blockHighlightCache.set(cacheKey, { lines: result, bytes: outBytes });
      blockHighlightBytes += outBytes;
    }
  }

  if (!byScope) {
    byScope = new Map();
    blockHighlightByLinesRef.set(lines, byScope);
  } else if (byScope.size >= MAX_BLOCK_VARIANTS_PER_ARRAY) {
    const oldest = byScope.keys().next().value;
    if (oldest !== undefined) byScope.delete(oldest);
  }
  byScope.set(scopeKey, result);
  return result;
}

/** Clear module-level syntax highlight LRU caches (for tests and memory-bound assertions). */
export function clearHighlightCaches(): void {
  lineHighlightScopes.clear();
  lineHighlightEntries = 0;
  lineHighlightBytes = 0;
  lastLineScopeKey = undefined;
  lastLineScopeBucket = undefined;
  blockHighlightCache.clear();
  blockHighlightBytes = 0;
}
