import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";

// Pi loads non-eager highlight.js grammars asynchronously via loadAllHighlightLanguages().
// Once SQL highlights differently from the plain mdCodeBlock fallback, all grammars are loaded.
let allHighlightGrammarsLoaded = false;

function highlightGrammarEpoch(theme: Theme): "eager" | "full" {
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

export function getEditSyntaxFingerprint(theme: Theme): string {
  // Match the foregrounds used by Pi's buildCliHighlightTheme and highlightCode fallback,
  // plus the lazy grammar-load epoch so caches invalidate when deferred languages finish loading.
  const colors = (["text", "muted", "syntaxComment", "syntaxKeyword", "syntaxFunction", "syntaxVariable", "syntaxString",
    "syntaxNumber", "syntaxType", "syntaxOperator", "syntaxPunctuation", "toolDiffAdded", "toolDiffRemoved", "mdCodeBlock"] as const)
    .map(color => theme.fg(color, "x")).join("\0");
  return `${colors}\0${highlightGrammarEpoch(theme)}`;
}
