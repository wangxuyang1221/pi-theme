import { cleanInlineText, cleanTerminalText } from "./explore-output.js";

export { cleanInlineText, cleanTerminalText };

/**
 * Matches credential-bearing field names while avoiding non-secret fields
 * such as `max_tokens`, `tokenCount`, `page_token`, `tokenizer`, `author`, or `author_id`.
 */
export const SECRET_KEY_RE =
  /^(?:token)$|api[-_]?key|(?:access|refresh|id|auth|api|bearer|session|oauth|csrf)[-_]?token|authorization|(?:^|[-_])auth(?:$|[-_])|bearer|password|passwd|secret|cookie|private[-_]?key|credential/iu;

const CAMEL_AUTH_KEY_RE = /(?:^auth[A-Z]|[a-z]Auth(?:$|[-_A-Z]))/u;

/** True when a key name identifies a credential or secret value. */
export function isSecretKey(key: string): boolean {
  return SECRET_KEY_RE.test(key) || CAMEL_AUTH_KEY_RE.test(key);
}

const SENSITIVE_QUERY_KEY_RE =
  /^(?:key|sig|signature)$/iu;

function isSensitiveQueryKey(key: string): boolean {
  return isSecretKey(key) || SENSITIVE_QUERY_KEY_RE.test(key);
}

const URI_SCHEME_RE = /\b[a-z][a-z0-9+.-]*:\/\//giu;
const URI_STOP_WS_RE = /[\p{White_Space}\p{Cc}]/u;
const SINGLE_QUOTE_AFTER_RE = /[\p{White_Space}\p{Cc},;)}\]>]/u;
const AUTH_HEADER_RE = /(\bauthorization\s*[:=]\s*)(?:bearer|basic|token)\s+[^\s"',;}\]]+/giu;
const BEARER_RE = /(\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu;
const DATA_URI_RE = /\bdata:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/=]{16,}/giu;
const REDACTED_URL_SENTINEL = "__PI_REDACTED_SENTINEL__";
const KEY_START_RE = /[A-Za-z_]/u;
const KEY_CHAR_RE = /[A-Za-z0-9_.-]/u;
const SCALAR_STOP_RE = /[\s&,;}\]'"<>)]/u;

/** Strip userinfo and sensitive query values from URIs (including custom schemes) in display strings. */
export function redactUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    let changed = false;
    if (url.username || url.password) {
      url.username = "";
      url.password = "";
      changed = true;
    }
    for (const key of new Set(url.searchParams.keys())) {
      if (isSensitiveQueryKey(key)) {
        const values = url.searchParams.getAll(key);
        if (values.some((v) => v !== "[redacted]")) {
          url.searchParams.set(key, REDACTED_URL_SENTINEL);
          changed = true;
        }
      }
    }
    if (!changed) return rawUrl;
    return url.toString().replaceAll(REDACTED_URL_SENTINEL, "[redacted]");
  } catch {
    // Fallback for URI templates or custom URIs that `new URL()` rejects.
    const strippedAuth = rawUrl.replace(/(:\/\/)[^@\s/]+@/u, "$1");
    const qIdx = strippedAuth.indexOf("?");
    if (qIdx < 0) return strippedAuth;
    const hashIdx = strippedAuth.indexOf("#", qIdx);
    const query = hashIdx < 0 ? strippedAuth.slice(qIdx + 1) : strippedAuth.slice(qIdx + 1, hashIdx);
    const hash = hashIdx < 0 ? "" : strippedAuth.slice(hashIdx);
    const redactedQuery = query.replace(/(^|&)([^=&]+)=([^&]*)/gu, (full, sep: string, key: string, value: string) => {
      let decodedKey = key;
      try {
        decodedKey = decodeURIComponent(key);
      } catch {
        // Keep raw key on malformed percent-escape.
      }
      if (!isSensitiveQueryKey(key) && !isSensitiveQueryKey(decodedKey)) return full;
      if (value === "[redacted]") return full;
      return `${sep}${key}=[redacted]`;
    });
    return `${strippedAuth.slice(0, qIdx + 1)}${redactedQuery}${hash}`;
  }
}

/**
 * Linear-time inline key/value redactor for plain text and truncated JSON.
 * Never skips past non-secret prefixes (e.g. `Error: token=SECRET`), and redacts
 * scalar, quoted, and composite (`[...]` / `{...}`) values under secret keys.
 */
function redactInlineSecrets(text: string): string {
  const out: string[] = [];
  let i = 0;
  let lastFlushed = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i]!;
    let quote = "";
    let keyStart = i;
    if (ch === '"' || ch === "'") {
      quote = ch;
      keyStart = i + 1;
    } else if (!KEY_START_RE.test(ch) || (i > 0 && KEY_CHAR_RE.test(text[i - 1]!))) {
      i++;
      continue;
    }

    if (keyStart >= len || !KEY_START_RE.test(text[keyStart]!)) {
      i++;
      continue;
    }

    let keyEnd = keyStart + 1;
    const maxKeyEnd = Math.min(len, keyStart + 64);
    while (keyEnd < maxKeyEnd && KEY_CHAR_RE.test(text[keyEnd]!)) {
      keyEnd++;
    }

    let p = keyEnd;
    if (quote) {
      if (p >= len || text[p] !== quote) {
        i++;
        continue;
      }
      p++;
    }

    const isJsonQuoted = quote === '"';
    while (
      p < len
      && (text[p] === " " || text[p] === "\t" || (isJsonQuoted && (text[p] === "\n" || text[p] === "\r")))
    ) {
      p++;
    }
    if (p >= len || (text[p] !== ":" && text[p] !== "=")) {
      i = quote ? i + 1 : keyEnd;
      continue;
    }

    const key = text.slice(keyStart, keyEnd);
    if (!isSecretKey(key)) {
      // Advance only past the key so any secret inside the value (e.g. `Error: token=...`) is still scanned.
      i = quote ? keyEnd + 1 : keyEnd;
      continue;
    }

    p++; // consume ':' or '='
    while (p < len && (text[p] === " " || text[p] === "\t")) p++;
    // Allow JSON whitespace (including newlines) between a key and its value.
    if (p < len && (text[p] === "\n" || text[p] === "\r")) {
      let peek = p;
      while (peek < len && (text[peek] === " " || text[peek] === "\t" || text[peek] === "\n" || text[peek] === "\r")) {
        peek++;
      }
      const nextCh = peek < len ? text[peek] : "";
      if (isJsonQuoted || nextCh === "[" || nextCh === "{" || nextCh === '"' || nextCh === "'") {
        p = peek;
      } else {
        i = p;
        continue;
      }
    }
    const valStart = p;
    if (valStart >= len || text[valStart] === "\n" || text[valStart] === "\r") {
      i = valStart;
      continue;
    }
    if (text.startsWith("[redacted]", valStart)) {
      i = valStart + "[redacted]".length;
      continue;
    }

    const firstVal = text[valStart]!;
    let valEnd = valStart;
    let replacement: string;

    if (firstVal === '"' || firstVal === "'") {
      let q = valStart + 1;
      while (q < len && text[q] !== "\n" && text[q] !== "\r") {
        if (text[q] === "\\" && q + 1 < len) {
          q += 2;
          continue;
        }
        if (text[q] === firstVal) {
          q++;
          break;
        }
        q++;
      }
      valEnd = q;
      replacement = `${firstVal}[redacted]${firstVal}`;
    } else if (firstVal === "[" || firstVal === "{") {
      let q = valStart;
      let depth = 0;
      let inStr = "";
      while (q < len) {
        const c = text[q]!;
        if (inStr) {
          if (c === "\\" && q + 1 < len) {
            q += 2;
            continue;
          }
          if (c === inStr) inStr = "";
          q++;
          continue;
        }
        if (c === '"' || c === "'") {
          inStr = c;
          q++;
          continue;
        }
        if (c === "[" || c === "{") {
          depth++;
          q++;
          continue;
        }
        if (c === "]" || c === "}") {
          depth--;
          q++;
          if (depth === 0) break;
          continue;
        }
        q++;
      }
      valEnd = q;
      replacement = quote === '"' ? '"[redacted]"' : "[redacted]";
    } else {
      let q = valStart;
      while (q < len && !SCALAR_STOP_RE.test(text[q]!)) q++;
      if (q === valStart) {
        i = valStart;
        continue;
      }
      valEnd = q;
      replacement = "[redacted]";
    }

    out.push(text.slice(lastFlushed, valStart), replacement);
    lastFlushed = valEnd;
    i = valEnd;
  }

  if (lastFlushed === 0) return text;
  out.push(text.slice(lastFlushed));
  return out.join("");
}

/**
 * Linear-time URI scanner tracking balanced `(...)` and `[...]` depths so nested
 * path parentheses (e.g. `Report_(Q4_(final)).pdf?signature=...`) and IPv6/redacted
 * brackets are redacted completely while outer enclosing delimiters stay intact.
 */
function redactUrisInText(text: string): string {
  URI_SCHEME_RE.lastIndex = 0;
  let match = URI_SCHEME_RE.exec(text);
  if (!match) return text;

  const out: string[] = [];
  let lastFlushed = 0;
  const len = text.length;

  while (match) {
    const start = match.index;
    if (start < lastFlushed) {
      match = URI_SCHEME_RE.exec(text);
      continue;
    }
    const enclosingSingleQuote = start > 0 && text[start - 1] === "'";
    let end = start + match[0].length;
    let parenDepth = 0;
    let bracketDepth = 0;
    while (end < len) {
      const ch = text[end]!;
      if (ch <= " " || URI_STOP_WS_RE.test(ch) || ch === '"' || ch === "<" || ch === ">") {
        break;
      }
      if (enclosingSingleQuote && ch === "'" && (end + 1 >= len || SINGLE_QUOTE_AFTER_RE.test(text[end + 1]!))) {
        break;
      }
      if (ch === "(") {
        parenDepth++;
      } else if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth--;
      } else if (ch === "[") {
        bracketDepth++;
      } else if (ch === "]") {
        if (bracketDepth === 0) break;
        bracketDepth--;
      }
      end++;
    }
    const raw = text.slice(start, end);
    const redacted = redactUrl(raw);
    if (redacted !== raw) {
      out.push(text.slice(lastFlushed, start), redacted);
      lastFlushed = end;
    }
    URI_SCHEME_RE.lastIndex = end;
    match = URI_SCHEME_RE.exec(text);
  }

  if (lastFlushed === 0) return text;
  out.push(text.slice(lastFlushed));
  return out.join("");
}

/** Redact common credential patterns in display-only text without altering persisted data. */
export function redactDisplayText(text: string): string {
  if (!text) return "";
  const pre = redactUrisInText(text.replace(DATA_URI_RE, "data:$1;base64,[omitted]"))
    .replace(AUTH_HEADER_RE, "$1[redacted]")
    .replace(BEARER_RE, "$1[redacted]");
  return redactInlineSecrets(pre);
}

const UNICODE_LINE_BREAK_RE = /\r\n|[\u000b\u000c\r\u0085\u2028\u2029]/gu;

function normalizeLineSeparators(text: string): string {
  return text.replace(UNICODE_LINE_BREAK_RE, "\n");
}

/** Sanitize and redact external text before terminal width measurement or wrapping. */
export function sanitizeDisplayText(text: string, maxChars = 65536): string {
  const sliced = text.length > maxChars ? text.slice(0, maxChars) : text;
  return redactDisplayText(cleanTerminalText(normalizeLineSeparators(sliced)));
}

/** Sanitize and redact a single-line display string. */
export function sanitizeInlineText(text: string, maxChars = 1024): string {
  const sliced = text.length > maxChars ? text.slice(0, maxChars) : text;
  return redactDisplayText(cleanInlineText(normalizeLineSeparators(sliced)));
}

export interface RedactedSnapshotResult {
  value: unknown;
  complete: boolean;
}

export interface RedactValueOptions {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
}

/**
 * Create a bounded, display-only redacted copy of arbitrary host objects.
 * Skips accessor properties, cycles, and non-plain objects to stay safe and fast.
 */
export function redactValueBounded(
  value: unknown,
  maxChars = 4096,
  options: RedactValueOptions = {},
): RedactedSnapshotResult {
  const maxDepth = options.maxDepth ?? 12;
  const maxNodes = options.maxNodes ?? 2048;
  let remaining = maxChars;
  let nodes = 0;
  let complete = true;
  const seen = new WeakSet<object>();

  const visit = (input: unknown, depth: number): unknown => {
    if (remaining <= 0 || ++nodes > maxNodes || depth > maxDepth) {
      complete = false;
      return "[truncated]";
    }
    if (typeof input === "string") {
      const clipped = input.length > remaining ? input.slice(0, remaining) : input;
      if (clipped.length < input.length) complete = false;
      remaining -= clipped.length;
      return redactDisplayText(cleanTerminalText(normalizeLineSeparators(clipped)));
    }
    remaining -= 8;
    if (input == null || typeof input === "number" || typeof input === "boolean") {
      return input;
    }
    if (typeof input !== "object" || seen.has(input)) {
      complete = false;
      return "[truncated]";
    }
    seen.add(input);
    if (Array.isArray(input)) {
      const out: unknown[] = [];
      for (let i = 0; i < input.length; i++) {
        if (remaining <= 0 || nodes > maxNodes) {
          complete = false;
          break;
        }
        out.push(visit(input[i], depth + 1));
      }
      return out;
    }
    const proto = Object.getPrototypeOf(input);
    if (proto !== null && proto !== Object.prototype) {
      complete = false;
      return "[object]";
    }
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(input)) {
      if (remaining <= key.length || nodes > maxNodes) {
        complete = false;
        break;
      }
      const desc = Object.getOwnPropertyDescriptor(input, key);
      if (!desc || !("value" in desc)) {
        complete = false;
        continue;
      }
      remaining -= key.length;
      if (isSecretKey(key)) {
        out[key] = "[redacted]";
      } else {
        out[key] = visit(desc.value, depth + 1);
      }
    }
    return out;
  };

  return { value: visit(value, 0), complete };
}
