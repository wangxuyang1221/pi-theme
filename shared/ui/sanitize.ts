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
const SCALAR_STOP_RE = /[\s&,;}\]'"<>)]/u;

const CHAR_KEY_START = 1;
const CHAR_KEY_CHAR = 2;
const CHAR_SCALAR_STOP = 4;
const CHAR_SINGLE_QUOTE_AFTER = 8;

const ASCII_CLASS = new Uint8Array(128);
for (let c = 0; c < 128; c++) {
  let flags = 0;
  if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f) {
    flags |= CHAR_KEY_START | CHAR_KEY_CHAR;
  } else if ((c >= 0x30 && c <= 0x39) || c === 0x2e || c === 0x2d) {
    flags |= CHAR_KEY_CHAR;
  }
  if (
    (c >= 0x09 && c <= 0x0d)
    || c === 0x20
    || c === 0x26 // &
    || c === 0x2c // ,
    || c === 0x3b // ;
    || c === 0x7d // }
    || c === 0x5d // ]
    || c === 0x27 // '
    || c === 0x22 // "
    || c === 0x3c // <
    || c === 0x3e // >
    || c === 0x29 // )
  ) {
    flags |= CHAR_SCALAR_STOP;
  }
  if (
    c <= 0x20
    || c === 0x7f
    || c === 0x2c // ,
    || c === 0x3b // ;
    || c === 0x29 // )
    || c === 0x7d // }
    || c === 0x5d // ]
    || c === 0x3e // >
  ) {
    flags |= CHAR_SINGLE_QUOTE_AFTER;
  }
  ASCII_CLASS[c] = flags;
}

function isKeyStartCode(code: number): boolean {
  return code < 128 && (ASCII_CLASS[code]! & CHAR_KEY_START) !== 0;
}

function isKeyCharCode(code: number): boolean {
  return code < 128 && (ASCII_CLASS[code]! & CHAR_KEY_CHAR) !== 0;
}

function isScalarStopAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code < 128) return (ASCII_CLASS[code]! & CHAR_SCALAR_STOP) !== 0;
  return SCALAR_STOP_RE.test(text[index]!);
}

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
  let out: string[] | undefined;
  let i = 0;
  let lastFlushed = 0;
  const len = text.length;

  while (i < len) {
    const c = text.charCodeAt(i);
    let quoteCode = 0;
    let keyStart = i;
    if (c === 0x22 || c === 0x27) {
      quoteCode = c;
      keyStart = i + 1;
    } else if (!isKeyStartCode(c) || (i > 0 && isKeyCharCode(text.charCodeAt(i - 1)))) {
      i++;
      continue;
    }

    if (keyStart >= len || !isKeyStartCode(text.charCodeAt(keyStart))) {
      i++;
      continue;
    }

    let keyEnd = keyStart + 1;
    const maxKeyEnd = Math.min(len, keyStart + 64);
    while (keyEnd < maxKeyEnd && isKeyCharCode(text.charCodeAt(keyEnd))) {
      keyEnd++;
    }

    let p = keyEnd;
    if (quoteCode !== 0) {
      if (p >= len || text.charCodeAt(p) !== quoteCode) {
        i++;
        continue;
      }
      p++;
    }

    const isJsonQuoted = quoteCode === 0x22;
    while (p < len) {
      const ws = text.charCodeAt(p);
      if (ws === 0x20 || ws === 0x09 || (isJsonQuoted && (ws === 0x0a || ws === 0x0d))) {
        p++;
      } else {
        break;
      }
    }
    if (p >= len) {
      i = quoteCode !== 0 ? i + 1 : keyEnd;
      continue;
    }
    const sep = text.charCodeAt(p);
    if (sep !== 0x3a && sep !== 0x3d) {
      i = quoteCode !== 0 ? i + 1 : keyEnd;
      continue;
    }

    const key = text.slice(keyStart, keyEnd);
    if (!isSecretKey(key)) {
      // Advance only past the key so any secret inside the value (e.g. `Error: token=...`) is still scanned.
      i = quoteCode !== 0 ? keyEnd + 1 : keyEnd;
      continue;
    }

    p++; // consume ':' or '='
    while (p < len) {
      const ws = text.charCodeAt(p);
      if (ws === 0x20 || ws === 0x09) p++;
      else break;
    }
    // Allow JSON whitespace (including newlines) between a key and its value.
    if (p < len) {
      const chAfter = text.charCodeAt(p);
      if (chAfter === 0x0a || chAfter === 0x0d) {
        let peek = p;
        while (peek < len) {
          const ws = text.charCodeAt(peek);
          if (ws === 0x20 || ws === 0x09 || ws === 0x0a || ws === 0x0d) peek++;
          else break;
        }
        const nextCode = peek < len ? text.charCodeAt(peek) : 0;
        if (
          isJsonQuoted
          || nextCode === 0x5b
          || nextCode === 0x7b
          || nextCode === 0x22
          || nextCode === 0x27
        ) {
          p = peek;
        } else {
          i = p;
          continue;
        }
      }
    }
    const valStart = p;
    if (valStart >= len) {
      i = valStart;
      continue;
    }
    const firstVal = text.charCodeAt(valStart);
    if (firstVal === 0x0a || firstVal === 0x0d) {
      i = valStart;
      continue;
    }
    if (firstVal === 0x5b && text.startsWith("[redacted]", valStart)) {
      i = valStart + 10;
      continue;
    }

    let valEnd = valStart;
    let replacement: string;

    if (firstVal === 0x22 || firstVal === 0x27) {
      let q = valStart + 1;
      while (q < len) {
        const ch = text.charCodeAt(q);
        if (ch === 0x0a || ch === 0x0d) break;
        if (ch === 0x5c && q + 1 < len) {
          q += 2;
          continue;
        }
        if (ch === firstVal) {
          q++;
          break;
        }
        q++;
      }
      valEnd = q;
      replacement = firstVal === 0x22 ? '"[redacted]"' : "'[redacted]'";
    } else if (firstVal === 0x5b || firstVal === 0x7b) {
      let q = valStart;
      let depth = 0;
      let inStr = 0;
      while (q < len) {
        const ch = text.charCodeAt(q);
        if (inStr !== 0) {
          if (ch === 0x5c && q + 1 < len) {
            q += 2;
            continue;
          }
          if (ch === inStr) inStr = 0;
          q++;
          continue;
        }
        if (ch === 0x22 || ch === 0x27) {
          inStr = ch;
          q++;
          continue;
        }
        if (ch === 0x5b || ch === 0x7b) {
          depth++;
          q++;
          continue;
        }
        if (ch === 0x5d || ch === 0x7d) {
          depth--;
          q++;
          if (depth === 0) break;
          continue;
        }
        q++;
      }
      valEnd = q;
      replacement = quoteCode === 0x22 ? '"[redacted]"' : "[redacted]";
    } else {
      let q = valStart;
      while (q < len && !isScalarStopAt(text, q)) q++;
      if (q === valStart) {
        i = valStart;
        continue;
      }
      valEnd = q;
      replacement = "[redacted]";
    }

    if (!out) out = [];
    out.push(text.slice(lastFlushed, valStart), replacement);
    lastFlushed = valEnd;
    i = valEnd;
  }

  if (!out) return text;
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

  let out: string[] | undefined;
  let lastFlushed = 0;
  const len = text.length;

  while (match) {
    const start = match.index;
    if (start < lastFlushed) {
      match = URI_SCHEME_RE.exec(text);
      continue;
    }
    const enclosingSingleQuote = start > 0 && text.charCodeAt(start - 1) === 0x27;
    let end = start + match[0].length;
    let parenDepth = 0;
    let bracketDepth = 0;
    while (end < len) {
      const code = text.charCodeAt(end);
      if (
        code <= 0x20
        || code === 0x22
        || code === 0x3c
        || code === 0x3e
        || code === 0x7f
        || (code >= 0x80 && URI_STOP_WS_RE.test(text[end]!))
      ) {
        break;
      }
      if (enclosingSingleQuote && code === 0x27) {
        if (end + 1 >= len) break;
        const afterCode = text.charCodeAt(end + 1);
        if (
          afterCode < 128
            ? (ASCII_CLASS[afterCode]! & CHAR_SINGLE_QUOTE_AFTER) !== 0
            : SINGLE_QUOTE_AFTER_RE.test(text[end + 1]!)
        ) {
          break;
        }
      }
      if (code === 0x28) {
        parenDepth++;
      } else if (code === 0x29) {
        if (parenDepth === 0) break;
        parenDepth--;
      } else if (code === 0x5b) {
        bracketDepth++;
      } else if (code === 0x5d) {
        if (bracketDepth === 0) break;
        bracketDepth--;
      }
      end++;
    }
    const raw = text.slice(start, end);
    const redacted = redactUrl(raw);
    if (redacted !== raw) {
      if (!out) out = [];
      out.push(text.slice(lastFlushed, start), redacted);
      lastFlushed = end;
    }
    URI_SCHEME_RE.lastIndex = end;
    match = URI_SCHEME_RE.exec(text);
  }

  if (!out) return text;
  out.push(text.slice(lastFlushed));
  return out.join("");
}

function hasBearerWordHint(text: string): boolean {
  const limit = text.length - 6;
  for (let i = 0; i <= limit; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x62 || c === 0x42) { // b/B
      const c1 = text.charCodeAt(i + 1);
      if (c1 === 0x65 || c1 === 0x45) { // e/E
        const c2 = text.charCodeAt(i + 2);
        const c3 = text.charCodeAt(i + 3);
        const c4 = text.charCodeAt(i + 4);
        const c5 = text.charCodeAt(i + 5);
        if (
          (c2 === 0x61 || c2 === 0x41)
          && (c3 === 0x72 || c3 === 0x52)
          && (c4 === 0x65 || c4 === 0x45)
          && (c5 === 0x72 || c5 === 0x52)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/** Single-pass check for clean printable ASCII strings that need neither cleaning nor redaction. */
function isCleanNonSecretAscii(text: string): boolean {
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x3a || c === 0x3d) return false; // ':' or '='
    if ((c >= 0x20 && c <= 0x7e) || c === 0x0a) continue;
    return false;
  }
  return len < 15 || !hasBearerWordHint(text);
}

/** Redact common credential patterns in display-only text without altering persisted data. */
export function redactDisplayText(text: string): string {
  if (!text) return "";
  let pre = text;
  const hasColon = pre.includes(":");
  if (hasColon && pre.includes(";") && pre.includes(",")) {
    pre = pre.replace(DATA_URI_RE, "data:$1;base64,[omitted]");
  }
  if (hasColon && pre.includes("://")) {
    pre = redactUrisInText(pre);
  }
  const hasColonOrEq = hasColon || pre.includes("=");
  if (hasColonOrEq) {
    pre = pre.replace(AUTH_HEADER_RE, "$1[redacted]");
  }
  if (pre.length >= 15 && hasBearerWordHint(pre)) {
    pre = pre.replace(BEARER_RE, "$1[redacted]");
  }
  if (!hasColonOrEq) {
    return pre;
  }
  return redactInlineSecrets(pre);
}

const UNICODE_LINE_BREAK_RE = /\r\n|[\u000b\u000c\r\u0085\u2028\u2029]/gu;

function normalizeLineSeparators(text: string): string {
  const len = text.length;
  let needsNormalize = false;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x0d || c === 0x0b || c === 0x0c || c === 0x85 || c === 0x2028 || c === 0x2029) {
      needsNormalize = true;
      break;
    }
  }
  return needsNormalize ? text.replace(UNICODE_LINE_BREAK_RE, "\n") : text;
}

/** Sanitize and redact external text before terminal width measurement or wrapping. */
export function sanitizeDisplayText(text: string, maxChars = 65536): string {
  const sliced = text.length > maxChars ? text.slice(0, maxChars) : text;
  if (isCleanNonSecretAscii(sliced)) return sliced;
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
  /** Skip `getOwnPropertyDescriptor` when traversing freshly `JSON.parse()`'d plain data. */
  readonly trustPlainData?: boolean;
}

/**
 * Create a bounded, display-only redacted copy of arbitrary host objects.
 * Skips accessor properties, cycles, and non-plain objects to stay safe and fast.
 */
export function redactValueBounded(
  value: unknown,
  maxChars = 4096,
  options?: RedactValueOptions,
): RedactedSnapshotResult {
  const maxDepth = options?.maxDepth ?? 12;
  const maxNodes = options?.maxNodes ?? 2048;
  const trustPlainData = options?.trustPlainData ?? false;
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
      if (isCleanNonSecretAscii(clipped)) return clipped;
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
    if (trustPlainData) {
      const record = input as Record<string, unknown>;
      for (const key in record) {
        if (remaining <= key.length || nodes > maxNodes) {
          complete = false;
          break;
        }
        remaining -= key.length;
        out[key] = isSecretKey(key) ? "[redacted]" : visit(record[key], depth + 1);
      }
      return out;
    }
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
