import { types } from "node:util";
import { highlightCode, Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";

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

// Pi loads non-eager highlight.js grammars asynchronously via loadAllHighlightLanguages().
// Once SQL highlights differently from the plain mdCodeBlock fallback, all grammars are loaded.
let allHighlightGrammarsLoaded = false;

const syntaxIdByTheme = new WeakMap<Theme, string>();
const syntaxIdByPayload = new Map<string, string>();
let nextSyntaxId = 0;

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
    && typeof Theme === "function"
    && !types.isProxy(theme)
    && theme instanceof Theme
    && Object.getPrototypeOf(theme) === Theme.prototype
    && !hasOwnThemeMethodOverride(theme)
  );
}

/** Return the lazy highlight.js grammar epoch (`"eager"` before deferred languages load, `"full"` once loaded). */
export function getHighlightGrammarEpoch(theme: Theme): "eager" | "full" {
  if (allHighlightGrammarsLoaded) return "full";
  try {
    const sample = "SELECT 1;";
    if (highlightCode(sample, "sql")[0] !== theme.fg("mdCodeBlock", sample)) {
      allHighlightGrammarsLoaded = true;
      return "full";
    }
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
  let id = theme && typeof theme === "object" ? syntaxIdByTheme.get(theme) : undefined;
  if (id !== undefined && hasOwnThemeMethodOverride(theme)) {
    syntaxIdByTheme.delete(theme);
    id = undefined;
  }
  if (id === undefined) {
    id = internSyntaxPayload(computeStaticSyntaxPayload(theme));
    if (canMemoizeTheme(theme)) syntaxIdByTheme.set(theme, id);
  }
  return `${id}:${getHighlightGrammarEpoch(theme)}`;
}
