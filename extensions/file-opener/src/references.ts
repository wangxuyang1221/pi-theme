import { fileURLToPath } from "node:url";
import { placeKey, type Hit, type MarkdownToken, type Origin, type Place, type Reference } from "./model.js";

const MAX_CANDIDATE_LENGTH = 4096;
const MAX_LINE_NUMBER = 999_999_999;

const CONTROL_OR_BIDI_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;
// Plain-text Markdown leaves can legitimately contain soft line breaks (`\n`, `\r`) and tabs (`\t`).
const PLAIN_DISALLOWED_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const SKIP_TOKEN_RE = /(?:https?|mailto|ftp|ssh|git|npm|builtin|file):\/\/|(?:mailto|npm|builtin|data|javascript):|www\.[A-Za-z0-9.-]+|\/\/|\\\\|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/iy;
const PURE_VERSION_RE = /^v?\d+(?:\.\d+)+$/i;

const EXTENSIONLESS_BARE_NAMES = new Set([
  "Makefile",
  "Dockerfile",
  "Containerfile",
  "Justfile",
  "Procfile",
  "Gemfile",
  "Rakefile",
  "Vagrantfile",
  "LICENSE",
  "CHANGELOG",
  "README",
  "CODEOWNERS",
  "AUTHORS",
  "NOTICE",
  "OWNERS",
  "BUILD",
  "WORKSPACE",
]);

const CJK_SCRIPT_RE = /\p{Script_Extensions=Han}|\p{Script_Extensions=Hiragana}|\p{Script_Extensions=Katakana}|\p{Script_Extensions=Hangul}/u;
const CJK_PUNCT_RE = /[，。；：！？、（）【】《》「」『』“”‘’—…·]/;
const PLAIN_SEGMENT_CHAR_RE = /[\p{L}\p{M}\p{N}._+@~&-]/u;
const CJK_DIR_SEGMENT_RE = /^[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}0-9._-]+$/u;

const HTML_VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

function parsePositiveInt(raw: string): number | undefined {
  if (!/^[1-9][0-9]{0,8}$/.test(raw)) return undefined;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 1 || num > MAX_LINE_NUMBER) return undefined;
  return num;
}

interface SuffixSplit {
  readonly path: string;
  readonly place?: Place;
}

/**
 * Split a valid trailing location suffix (`:line`, `:line:col`, `:line-end`, `#Lline`, `#LlineCcol`, `#Lline-Lend`).
 * Returns `undefined` when a malformed or dangling location suffix is detected so invalid locations are never truncated.
 */
export function splitPlaceSuffix(raw: string, platform: NodeJS.Platform): SuffixSplit | undefined {
  // Check for hash fragment `#...` first.
  const hashIdx = raw.indexOf("#");
  if (hashIdx !== -1) {
    const base = raw.slice(0, hashIdx);
    const frag = raw.slice(hashIdx + 1);
    if (!base) return undefined;
    // Reject mixed colon + hash suffixes (e.g. `a.ts:10#L20`).
    const colonAfterDrive = platform === "win32" && /^[A-Za-z]:[\\/]/.test(base) ? base.indexOf(":", 2) : base.indexOf(":");
    if (colonAfterDrive !== -1) return undefined;

    const pointMatch = /^L([1-9][0-9]{0,8})C([1-9][0-9]{0,8})$/.exec(frag);
    if (pointMatch) {
      const line = parsePositiveInt(pointMatch[1]!);
      const column = parsePositiveInt(pointMatch[2]!);
      if (line === undefined || column === undefined) return undefined;
      return { path: base, place: { kind: "point", line, column } };
    }
    const rangeMatch = /^L([1-9][0-9]{0,8})-L?([1-9][0-9]{0,8})$/.exec(frag);
    if (rangeMatch) {
      const line = parsePositiveInt(rangeMatch[1]!);
      const endLine = parsePositiveInt(rangeMatch[2]!);
      if (line === undefined || endLine === undefined || endLine < line) return undefined;
      return { path: base, place: { kind: "range", line, endLine } };
    }
    const lineMatch = /^L([1-9][0-9]{0,8})$/.exec(frag);
    if (lineMatch) {
      const line = parsePositiveInt(lineMatch[1]!);
      if (line === undefined) return undefined;
      return { path: base, place: { kind: "line", line } };
    }
    return undefined;
  }

  // Check for colon suffix after optional Windows drive prefix (`C:\` or `C:/`).
  const searchStart = platform === "win32" && /^[A-Za-z]:[\\/]/.test(raw) ? 2 : 0;
  const firstColon = raw.indexOf(":", searchStart);
  if (firstColon === -1) {
    return { path: raw };
  }

  const base = raw.slice(0, firstColon);
  const suffix = raw.slice(firstColon);
  if (!base) return undefined;

  const pointMatch = /^:([1-9][0-9]{0,8}):([1-9][0-9]{0,8})$/.exec(suffix);
  if (pointMatch) {
    const line = parsePositiveInt(pointMatch[1]!);
    const column = parsePositiveInt(pointMatch[2]!);
    if (line === undefined || column === undefined) return undefined;
    return { path: base, place: { kind: "point", line, column } };
  }
  const rangeMatch = /^:([1-9][0-9]{0,8})-([1-9][0-9]{0,8})$/.exec(suffix);
  if (rangeMatch) {
    const line = parsePositiveInt(rangeMatch[1]!);
    const endLine = parsePositiveInt(rangeMatch[2]!);
    if (line === undefined || endLine === undefined || endLine < line) return undefined;
    return { path: base, place: { kind: "range", line, endLine } };
  }
  const lineMatch = /^:([1-9][0-9]{0,8})$/.exec(suffix);
  if (lineMatch) {
    const line = parsePositiveInt(lineMatch[1]!);
    if (line === undefined) return undefined;
    return { path: base, place: { kind: "line", line } };
  }
  return undefined;
}

function validatePathSegments(pathText: string, origin: Origin, platform: NodeJS.Platform): boolean {
  if (!pathText || pathText.length > MAX_CANDIDATE_LENGTH) return false;
  if (CONTROL_OR_BIDI_RE.test(pathText)) return false;

  // Reject network/UNC/protocol-relative forms.
  if (pathText.startsWith("//") || pathText.startsWith("\\\\")) return false;
  // Reject bare tilde or ~user forms; only `~/` (and `~\` on Windows) is expanded.
  if (pathText === "~" || (pathText.startsWith("~") && !pathText.startsWith("~/") && !(platform === "win32" && pathText.startsWith("~\\")))) {
    return false;
  }

  let body = pathText;
  let hasPrefix = false;

  if (platform === "win32" && /^[A-Za-z]:[\\/]/.test(body)) {
    hasPrefix = true;
    body = body.slice(3);
  } else if (platform !== "win32" && (/^[A-Za-z]:[\\/]/.test(body) || body.includes("\\"))) {
    return false;
  } else if (body.startsWith("~/") || (platform === "win32" && body.startsWith("~\\"))) {
    hasPrefix = true;
    body = body.slice(2);
  } else if (body.startsWith("./") || (platform === "win32" && body.startsWith(".\\"))) {
    hasPrefix = true;
    body = body.slice(2);
  } else if (body.startsWith("../") || (platform === "win32" && body.startsWith("..\\"))) {
    hasPrefix = true;
    body = body.slice(3);
  } else if (body.startsWith("/")) {
    hasPrefix = true;
    body = body.slice(1);
  }

  if (!body) return false;
  // Reject trailing separator (directories).
  if (body.endsWith("/") || (platform === "win32" && body.endsWith("\\"))) return false;

  const sepRe = platform === "win32" ? /[\\/]/ : /\//;
  const segments = body.split(sepRe);
  if (segments.some((seg) => seg.length === 0)) return false;

  // Reject shell operators inside inline code while allowing real filenames starting with `-`
  // or spaces (e.g. `-draft.md`, `go notes.md`, `My Project/note.md`); non-existent command
  // strings like `pnpm test src/main.ts` never split and are rejected on disk by `inspectTarget`.
  if (origin === "code" && /(?:&&|\|\||[;|<>]|\$\()/.test(pathText)) {
    return false;
  }

  const last = segments[segments.length - 1]!;
  if (last === "." || last === "..") return false;
  if (last.includes(":")) return false;

  const hasSeparator = hasPrefix || segments.length > 1;
  if (!hasSeparator) {
    // Explicit Markdown links allow extensionless single filenames.
    if (origin === "link") return true;
    if (PURE_VERSION_RE.test(last)) return false;
    if (EXTENSIONLESS_BARE_NAMES.has(last)) return true;
    // Dotfile (e.g. `.gitignore`, `.env.example`)
    if (last.startsWith(".") && last.length >= 2 && /[A-Za-z0-9]/.test(last.slice(1))) return true;
    // Standard stem.ext with non-numeric extension
    const dotIdx = last.lastIndexOf(".");
    if (dotIdx > 0 && dotIdx < last.length - 1) {
      const ext = last.slice(dotIdx + 1);
      if (/[A-Za-z]/.test(ext) && /^[A-Za-z0-9_+-]{1,16}$/.test(ext)) {
        return true;
      }
    }
    return false;
  }

  return true;
}

function parseLinkHref(rawHref: string, platform: NodeJS.Platform): Reference | undefined {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.length > MAX_CANDIDATE_LENGTH) return undefined;
  if (CONTROL_OR_BIDI_RE.test(trimmed)) return undefined;
  if (trimmed.startsWith("#")) return undefined;

  // Handle explicit `file://` URLs with strict validation.
  if (/^file:/i.test(trimmed)) {
    if (!/^file:\/\//i.test(trimmed)) return undefined;
    // Split optional `#L...` fragment before fileURLToPath.
    const hashIdx = trimmed.indexOf("#");
    const urlPart = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
    const fragPart = hashIdx === -1 ? "" : trimmed.slice(hashIdx);
    if (urlPart.includes("?")) return undefined;
    if (/%2f|%5c/i.test(urlPart)) return undefined;

    let parsed: URL;
    try {
      parsed = new URL(urlPart);
    } catch {
      return undefined;
    }
    if (parsed.protocol !== "file:") return undefined;
    if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") return undefined;
    if (parsed.search) return undefined;

    let place: Place | undefined;
    if (fragPart) {
      const split = splitPlaceSuffix(`placeholder${fragPart}`, platform);
      if (!split || !split.place) return undefined;
      place = split.place;
    }

    let fsPath: string;
    try {
      fsPath = fileURLToPath(parsed);
    } catch {
      return undefined;
    }
    if (!validatePathSegments(fsPath, "link", platform)) return undefined;
    return { origin: "link", raw: trimmed, path: fsPath, ...(place ? { place } : {}) };
  }

  // Reject any other URI scheme (http, https, mailto, cursor, javascript, etc.).
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const beforeColon = trimmed.slice(0, colonIdx);
    const isWindowsDrive = platform === "win32" && /^[A-Za-z]$/.test(beforeColon) && /^[\\/]/.test(trimmed.slice(colonIdx + 1));
    const isLineSuffix = /^\d/.test(trimmed.slice(colonIdx + 1));
    if (!isWindowsDrive && !isLineSuffix && /^[a-zA-Z][a-zA-Z0-9+.-]*$/.test(beforeColon)) {
      return undefined;
    }
  }

  // Reject queries in local Markdown links.
  const hashIdx = trimmed.indexOf("#");
  const beforeHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
  if (beforeHash.includes("?")) return undefined;

  const split = splitPlaceSuffix(trimmed, platform);
  if (!split) return undefined;
  if (/%2f|%5c/i.test(split.path)) return undefined;

  let decoded: string;
  try {
    decoded = decodeURIComponent(split.path);
  } catch {
    return undefined;
  }
  if (!validatePathSegments(decoded, "link", platform)) return undefined;
  return {
    origin: "link",
    raw: trimmed,
    path: decoded,
    ...(split.place ? { place: split.place } : {}),
  };
}

/**
 * Parse a single candidate reference string for the given origin (`plain`, `code`, or `link`).
 */
export function parseReference(raw: string, origin: Origin, platform: NodeJS.Platform): Reference | undefined {
  if (!raw || raw.length > MAX_CANDIDATE_LENGTH) return undefined;
  if (CONTROL_OR_BIDI_RE.test(raw)) return undefined;

  if (origin === "link") {
    return parseLinkHref(raw, platform);
  }

  if (origin === "plain" && /\s/.test(raw)) return undefined;
  if (raw.includes("?")) return undefined;
  if (EMAIL_RE.test(raw)) return undefined;
  if (/^(?:https?|mailto|ftp|ssh|git|npm|builtin|data|javascript):/i.test(raw)) return undefined;
  if (/^www\./i.test(raw)) return undefined;

  // Reject unknown `scheme://...` or `scheme:...` (unless Windows drive or numeric line suffix).
  const colonIdx = raw.indexOf(":");
  if (colonIdx > 0) {
    const beforeColon = raw.slice(0, colonIdx);
    const afterColon = raw.slice(colonIdx + 1);
    const isWinDrive = platform === "win32" && /^[A-Za-z]$/.test(beforeColon) && /^[\\/]/.test(afterColon);
    const isNumericSuffix = /^[1-9]/.test(afterColon);
    if (!isWinDrive && !isNumericSuffix && /^[a-zA-Z][a-zA-Z0-9+.-]*$/.test(beforeColon)) {
      return undefined;
    }
  }

  const split = splitPlaceSuffix(raw, platform);
  if (!split) return undefined;
  if (!validatePathSegments(split.path, origin, platform)) return undefined;

  return {
    origin,
    raw,
    path: split.path,
    ...(split.place ? { place: split.place } : {}),
  };
}

function isLeftBoundary(ch: string | undefined): boolean {
  if (ch === undefined) return true;
  if (/\s/.test(ch)) return true;
  if (CJK_SCRIPT_RE.test(ch) || CJK_PUNCT_RE.test(ch)) return true;
  if ("\"'`([{<*_=~>+|:;,!?•●✦›❯".includes(ch)) return true;
  return false;
}

function isHardStopChar(ch: string): boolean {
  if (/\s/.test(ch)) return true;
  if (CJK_PUNCT_RE.test(ch)) return true;
  if ("\"'`<>|*".includes(ch)) return true;
  return false;
}

function isPlainPathChar(ch: string, platform: NodeJS.Platform): boolean {
  if (ch === "/" || ch === ":" || ch === "#") return true;
  if (platform === "win32" && ch === "\\") return true;
  if (ch === "(" || ch === ")" || ch === "[" || ch === "]" || ch === "{" || ch === "}") return true;
  return PLAIN_SEGMENT_CHAR_RE.test(ch);
}

function matchSkipToken(text: string, index: number): number {
  SKIP_TOKEN_RE.lastIndex = index;
  if (SKIP_TOKEN_RE.test(text)) {
    let end = index;
    while (end < text.length && !isHardStopChar(text[end]!)) end++;
    return end;
  }
  return -1;
}

/**
 * Strip balanced wrapper brackets enclosing the entire candidate (e.g. `(README.md)` or
 * `(app/(auth)/[id]/page.tsx)`) and unmatched leading opening brackets, while preserving
 * filenames or leading route segments that start with paired brackets like `[id].tsx`
 * or `(auth)/page.tsx`.
 */
function stripEnclosingBrackets(candidate: string): { readonly text: string; readonly leadTrim: number } {
  let start = 0;
  let end = candidate.length;
  while (start < end) {
    const open = candidate[start]!;
    const close = open === "(" ? ")" : open === "[" ? "]" : open === "{" ? "}" : undefined;
    if (!close) break;

    let depth = 0;
    let matchIndex = -1;
    for (let k = start; k < end; k++) {
      const c = candidate[k]!;
      if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) {
          matchIndex = k;
          break;
        }
      }
    }

    if (matchIndex === end - 1) {
      start++;
      end--;
      continue;
    }
    if (matchIndex === -1) {
      start++;
      continue;
    }
    break;
  }
  return { text: candidate.slice(start, end), leadTrim: start };
}

function trimTrailingDelimiters(candidate: string): string {
  let end = candidate.length;
  while (end > 0) {
    const ch = candidate[end - 1]!;
    if (ch === "," || ch === ";" || ch === "!" || ch === "?" || ch === ":") {
      end--;
      continue;
    }
    if (ch === ".") {
      // Strip trailing sentence period, but keep leading dot of dotfiles (e.g. `.env`).
      if (end > 1 && candidate[end - 2] !== "/") {
        end--;
        continue;
      }
      break;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      const open = ch === ")" ? "(" : ch === "]" ? "[" : "{";
      const slice = candidate.slice(0, end);
      let openCount = 0;
      let closeCount = 0;
      for (const c of slice) {
        if (c === open) openCount++;
        else if (c === ch) closeCount++;
      }
      if (closeCount > openCount) {
        end--;
        continue;
      }
    }
    break;
  }
  return candidate.slice(0, end);
}

/**
 * Trim trailing CJK prose attached without whitespace after an ASCII file extension or location suffix,
 * e.g. `请看src/main.ts:42这个文件` -> `src/main.ts:42`, while preserving `docs/架构设计.md`.
 */
function trimTrailingCjkProse(candidate: string): string {
  const firstCjkAtTail = /([:\d]|[A-Za-z0-9_+-])([\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}]+)$/u.exec(candidate);
  if (!firstCjkAtTail) return candidate;
  const cut = candidate.length - firstCjkAtTail[2]!.length;
  const prefix = candidate.slice(0, cut);
  if (
    /(?::\d+(?::\d+|-\d+)?|#L\d+(?:C\d+|-L?\d+)?)$/.test(prefix)
    || /\.[A-Za-z][A-Za-z0-9_+-]{0,15}$/.test(prefix)
  ) {
    return prefix;
  }
  return candidate;
}

export function scanLeaf(
  text: string,
  origin: "plain" | "code",
  platform: NodeJS.Platform,
): readonly Omit<Hit, "leaf">[] {
  if (!text) return [];
  if (origin === "code" ? CONTROL_OR_BIDI_RE.test(text) : PLAIN_DISALLOWED_CONTROL_RE.test(text)) {
    return [];
  }

  if (origin === "code") {
    const trimmedStart = text.length - text.trimStart().length;
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > MAX_CANDIDATE_LENGTH) return [];

    // Treat each inline-code span strictly as a single path so filenames containing spaces or commas
    // (e.g. `docs/notes.md draft.md`, `special/notes.md,appendix.md`, `My Project/note.md`) never split into wrong files.
    const single = parseReference(trimmed, "code", platform);
    if (single) {
      return [{ start: trimmedStart, end: trimmedStart + trimmed.length, ref: single }];
    }
    return [];
  }

  const hits: Omit<Hit, "leaf">[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (isHardStopChar(ch)) {
      i++;
      continue;
    }

    const prev = i > 0 ? text[i - 1] : undefined;
    if (!isLeftBoundary(prev)) {
      i++;
      continue;
    }

    // Consume URLs / emails / scheme prefixes intact so inner segments are never matched.
    const skipEnd = matchSkipToken(text, i);
    if (skipEnd !== -1) {
      i = skipEnd;
      continue;
    }

    if (!isPlainPathChar(ch, platform)) {
      i++;
      continue;
    }

    if (CJK_SCRIPT_RE.test(ch)) {
      let j = i;
      while (j < text.length && j - i < MAX_CANDIDATE_LENGTH) {
        const c = text[j]!;
        if (isHardStopChar(c) || !isPlainPathChar(c, platform)) break;
        j++;
      }
      let rawSlice = text.slice(i, j);
      rawSlice = trimTrailingDelimiters(rawSlice);
      rawSlice = trimTrailingCjkProse(rawSlice);
      rawSlice = trimTrailingDelimiters(rawSlice);

      const sepChar = platform === "win32" ? /[\\/]/ : /\//;
      const firstSep = rawSlice.search(sepChar);
      const isCjkDirPath = firstSep > 0 && CJK_DIR_SEGMENT_RE.test(rawSlice.slice(0, firstSep));
      const isCjkBareFile = firstSep === -1;

      if (rawSlice.length > 0 && (isCjkDirPath || isCjkBareFile)) {
        const ref = parseReference(rawSlice, "plain", platform);
        if (ref) {
          hits.push({ start: i, end: i + rawSlice.length, ref });
          i += rawSlice.length;
          continue;
        }
      }
      i++;
      continue;
    }

    let j = i;
    while (j < text.length && j - i < MAX_CANDIDATE_LENGTH) {
      const c = text[j]!;
      if (isHardStopChar(c)) break;
      if (!isPlainPathChar(c, platform)) break;
      j++;
    }

    let rawSlice = text.slice(i, j);
    rawSlice = trimTrailingDelimiters(rawSlice);
    rawSlice = trimTrailingCjkProse(rawSlice);
    rawSlice = trimTrailingDelimiters(rawSlice);
    const peeled = stripEnclosingBrackets(rawSlice);
    const candidateStart = i + peeled.leadTrim;
    rawSlice = trimTrailingDelimiters(peeled.text);

    if (rawSlice.length > 0) {
      const ref = parseReference(rawSlice, "plain", platform);
      if (ref) {
        hits.push({ start: candidateStart, end: candidateStart + rawSlice.length, ref });
        i = candidateStart + rawSlice.length;
        continue;
      }
    }

    i = Math.max(i + 1, j);
  }

  return hits;
}

function updateInlineHtmlStack(rawHtml: string, stack: string[]): boolean {
  const trimmed = rawHtml.trim();
  if (trimmed.startsWith("<!--") || trimmed.endsWith("/>")) return false;
  const closeMatch = /^<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>$/.exec(trimmed);
  if (closeMatch) {
    const tag = closeMatch[1]!.toLowerCase();
    const idx = stack.lastIndexOf(tag);
    if (idx !== -1) {
      stack.length = idx;
      return false;
    }
    return true; // Unmatched close tag: skip rest of inline sequence conservatively.
  }
  const openMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)(?:[\s>]|$)/.exec(trimmed);
  if (openMatch) {
    const tag = openMatch[1]!.toLowerCase();
    if (!HTML_VOID_TAGS.has(tag)) {
      stack.push(tag);
    }
  }
  return false;
}

function visitInlineTokens(
  tokens: readonly MarkdownToken[],
  platform: NodeJS.Platform,
  hits: Hit[],
): void {
  const htmlStack: string[] = [];
  for (const token of tokens) {
    if (token.type === "html") {
      const raw = typeof token.raw === "string" ? token.raw : (typeof token.text === "string" ? token.text : "");
      if (updateInlineHtmlStack(raw, htmlStack)) {
        break;
      }
      continue;
    }
    if (htmlStack.length > 0) continue;

    switch (token.type) {
      case "text":
        if (Array.isArray(token.tokens) && token.tokens.length > 0) {
          visitInlineTokens(token.tokens, platform, hits);
        } else if (typeof token.text === "string" && token.text.length > 0) {
          for (const h of scanLeaf(token.text, "plain", platform)) {
            hits.push({ leaf: token, ...h });
          }
        }
        break;
      case "codespan":
        if (typeof token.text === "string" && token.text.length > 0) {
          for (const h of scanLeaf(token.text, "code", platform)) {
            hits.push({ leaf: token, ...h });
          }
        }
        break;
      case "link":
        if (typeof token.href === "string" && token.href.length > 0) {
          const ref = parseReference(token.href, "link", platform);
          if (ref) {
            hits.push({ leaf: token, start: 0, end: token.href.length, ref });
          }
        }
        break;
      case "paragraph":
      case "strong":
      case "em":
      case "del":
        if (Array.isArray(token.tokens)) {
          visitInlineTokens(token.tokens, platform, hits);
        }
        break;
      default:
        // Never recurse into `image`, `latex`, `escape`, `br`, or unknown inline tokens.
        break;
    }
  }
}

function visitBlockTokens(
  tokens: readonly MarkdownToken[],
  platform: NodeJS.Platform,
  hits: Hit[],
): void {
  for (const token of tokens) {
    switch (token.type) {
      case "paragraph":
      case "heading":
        if (Array.isArray(token.tokens)) {
          visitInlineTokens(token.tokens, platform, hits);
        }
        break;
      case "blockquote":
        if (Array.isArray(token.tokens)) {
          visitBlockTokens(token.tokens, platform, hits);
        }
        break;
      case "list":
        if (Array.isArray(token.items)) {
          for (const item of token.items) {
            if (Array.isArray(item.tokens)) {
              visitBlockTokens(item.tokens, platform, hits);
            }
          }
        }
        break;
      case "table":
        if (Array.isArray(token.header)) {
          for (const cell of token.header) {
            if (Array.isArray(cell.tokens)) {
              visitInlineTokens(cell.tokens, platform, hits);
            }
          }
        }
        if (Array.isArray(token.rows)) {
          for (const row of token.rows) {
            for (const cell of row) {
              if (Array.isArray(cell.tokens)) {
                visitInlineTokens(cell.tokens, platform, hits);
              }
            }
          }
        }
        break;
      case "text":
        if (Array.isArray(token.tokens) && token.tokens.length > 0) {
          visitInlineTokens(token.tokens, platform, hits);
        } else if (typeof token.text === "string" && token.text.length > 0) {
          for (const h of scanLeaf(token.text, "plain", platform)) {
            hits.push({ leaf: token, ...h });
          }
        }
        break;
      default:
        // Explicitly skip `code`, `html`, `latexBlock`, `def`, `hr`, `space`, and unknown blocks.
        break;
    }
  }
}

export function collectReferences(tokens: readonly MarkdownToken[], platform: NodeJS.Platform): readonly Hit[] {
  const hits: Hit[] = [];
  visitBlockTokens(tokens, platform, hits);
  return hits;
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
