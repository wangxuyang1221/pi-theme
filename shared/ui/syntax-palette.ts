import { highlightCode, Theme } from "@earendil-works/pi-coding-agent";

// Pi loads non-eager highlight.js grammars asynchronously via loadAllHighlightLanguages().
// Once SQL highlights differently from the plain mdCodeBlock fallback, all grammars are loaded.
let allHighlightGrammarsLoaded = false;

// Pi's global theme proxy changes the frozen palette object on theme or terminal changes.
// Only native methods can be keyed by that object. Custom themes are sampled by value.
export function getThemeMemoToken(theme: Theme): object | undefined {
  if (typeof Theme !== "function" || theme.constructor !== Theme) return undefined;
  const native = Theme.prototype;
  if (theme.fg !== native.fg || theme.bg !== native.bg || theme.bold !== native.bold ||
      theme.getFgAnsi !== native.getFgAnsi || theme.getBgAnsi !== native.getBgAnsi ||
      theme.getColorMode !== native.getColorMode) return undefined;
  const colors = theme.colors;
  return colors && Object.isFrozen(colors) ? colors : undefined;
}

const tokens = new WeakMap<object, number>();
let sequence = 0;

export function paletteKey(theme: Theme): string | undefined {
  const token = getThemeMemoToken(theme);
  if (!token) return undefined;
  let id = tokens.get(token);
  if (!id) tokens.set(token, id = ++sequence);
  return "p" + id;
}

let eagerEpochCheckedThisTurn = false;

export function highlightGrammarEpoch(theme: Theme): "eager" | "full" {
  if (allHighlightGrammarsLoaded) return "full";
  if (eagerEpochCheckedThisTurn) return "eager";
  try {
    const sample = "SELECT 1;";
    if (highlightCode(sample, "sql")[0] !== theme.fg("mdCodeBlock", sample)) {
      allHighlightGrammarsLoaded = true;
      return "full";
    }
  } catch {
    // Stay in eager epoch if highlighting fails in a custom host stub.
  }
  eagerEpochCheckedThisTurn = true;
  queueMicrotask(() => { eagerEpochCheckedThisTurn = false; });
  return "eager";
}

const syntaxColors = new WeakMap<object, string>();

export function getEditSyntaxFingerprint(theme: Theme): string {
  // Match the foregrounds used by Pi's buildCliHighlightTheme and highlightCode fallback,
  // plus the lazy grammar-load epoch so caches invalidate when deferred languages finish loading.
  const token = getThemeMemoToken(theme);
  let colors = token && syntaxColors.get(token);
  if (!colors) {
    colors = (["text", "muted", "syntaxComment", "syntaxKeyword", "syntaxFunction", "syntaxVariable", "syntaxString",
      "syntaxNumber", "syntaxType", "syntaxOperator", "syntaxPunctuation", "toolDiffAdded", "toolDiffRemoved", "mdCodeBlock"] as const)
      .map(color => theme.fg(color, "x")).join("\0");
    if (token) syntaxColors.set(token, colors);
  }
  return `${colors}\0${highlightGrammarEpoch(theme)}`;
}
