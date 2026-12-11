import { isSecretKey } from "./sanitize.js";

export type RecordValue = Record<string, unknown>;
export const record = (value: unknown): RecordValue | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;

function ansiCodeLength(str: string, pos: number): number {
  const length = str.length;
  if (pos + 1 >= length) return 0;
  const next = str.charCodeAt(pos + 1);
  // CSI sequence: ESC [ ... m/G/K/H/J (matches host pi-tui stripTerminalSequences)
  if (next === 0x5b) {
    for (let j = pos + 2; j < length; j++) {
      const c = str.charCodeAt(j);
      if (c === 0x6d || c === 0x47 || c === 0x4b || c === 0x48 || c === 0x4a) {
        return j + 1 - pos;
      }
    }
    return 0;
  }
  // OSC (ESC ]) and APC (ESC _) terminated by BEL or ST (ESC \)
  if (next === 0x5d || next === 0x5f) {
    for (let j = pos + 2; j < length; j++) {
      const c = str.charCodeAt(j);
      if (c === 0x07) return j + 1 - pos;
      if (c === 0x1b && j + 1 < length && str.charCodeAt(j + 1) === 0x5c) return j + 2 - pos;
    }
    return 0;
  }
  return 0;
}

export function clean(value: unknown, limit = 4096): string {
  const raw = typeof value === "string" ? value : String(value ?? "");
  const text = raw.length > limit ? raw.slice(0, limit) : raw;
  const length = text.length;
  let out = "";
  let start = 0;
  let dirty = false;
  for (let i = 0; i < length; i++) {
    const code = text.charCodeAt(i);
    if ((code >= 0x20 && code <= 0x7e) || code === 0x0a) continue;
    if (code === 0x09) {
      out += text.slice(start, i) + "  ";
      start = i + 1;
      dirty = true;
      continue;
    }
    if (code === 0x1b) {
      const ansiLen = ansiCodeLength(text, i);
      out += text.slice(start, i);
      if (ansiLen > 0) {
        i += ansiLen - 1;
      }
      start = i + 1;
      dirty = true;
      continue;
    }
    if (
      code <= 0x08
      || (code >= 0x0b && code <= 0x1f)
      || (code >= 0x7f && code <= 0x9f)
      || (code >= 0x202a && code <= 0x202e)
      || (code >= 0x2066 && code <= 0x2069)
    ) {
      out += text.slice(start, i);
      start = i + 1;
      dirty = true;
    }
  }
  if (!dirty) {
    return raw.length > limit && raw.length - limit >= DETACH_MIN_DROPPED ? detach(text) : text;
  }
  return start < length ? out + text.slice(start) : out;
}

export const inline = (value: unknown, limit = 512): string => clean(value, limit).replace(/\s+/gu, " ").trim();
/** Clipped prefixes shorter than their source by at least this many code units are copied out. */
const DETACH_MIN_DROPPED = 1024;
/**
 * Copy into an independent flat string. A plain slice may keep the whole source string alive;
 * the UTF-16LE round trip preserves every code unit, including lone surrogates.
 */
const detach = (text: string): string => Buffer.from(text, "utf16le").toString("utf16le");

/** Return a prefix of `text` up to `limit` code units without retaining a much larger source string. */
export function detachPrefix(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit);
  return text.length - limit >= DETACH_MIN_DROPPED ? detach(prefix) : prefix;
}

/** Bounded work and allocation, including arbitrarily wide or cyclic extension results. */
export function snapshot(value: unknown, maxChars: number, redact = false): { value: unknown; complete: boolean; chars: number } {
  let left = maxChars, complete = true, nodes = 0;
  const seen = new WeakSet<object>();
  const visit = (input: unknown, depth: number): unknown => {
    if (left <= 0 || ++nodes > 2048 || depth > 12) { complete = false; return undefined; }
    if (typeof input === "string") {
      const out = input.slice(0, left); left -= out.length;
      if (out.length < input.length) {
        complete = false;
        if (out.length > 0 && input.length - out.length >= DETACH_MIN_DROPPED) return detach(out);
      }
      return out;
    }
    left -= 16;
    if (input == null || typeof input === "number" || typeof input === "boolean") return input;
    if (typeof input !== "object" || seen.has(input)) { complete = false; return undefined; }
    seen.add(input);
    if (Array.isArray(input)) {
      const output: unknown[] = [];
      for (const item of input) { if (left <= 0 || nodes > 2048) { complete = false; break; } output.push(visit(item, depth + 1)); }
      return output;
    }
    const output: RecordValue = Object.create(null);
    for (const key in input) {
      if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
      if (left <= key.length || nodes > 2048) { complete = false; break; }
      left -= key.length;
      output[key] = redact && isSecretKey(key) ? "[redacted]" : visit((input as RecordValue)[key], depth + 1);
    }
    return output;
  };
  return { value: visit(value, 0), complete, chars: maxChars - Math.max(0, left) };
}

export interface CapturedResult {
  content: Array<{ type: "text"; text: string }>;
  details?: unknown;
}
export interface ResultCapture { result: CapturedResult; complete: boolean; bytes: number; revision: number }

/** Result previews only; original tool output and persistent session data are never changed. */
export class ResultCache {
  private entries = new Map<string, ResultCapture>();
  bytes = 0;
  version = 0;
  readonly listeners = new Set<(id?: string) => void>();
  private revision = 0;
  constructor(readonly budget = 4 * 1024 * 1024, readonly perResult = 64 * 1024) {}
  private notify(id?: string): void {
    for (const listener of this.listeners) listener(id);
  }
  set(id: string, input: unknown): void {
    this.delete(id);
    const obj = record(input);
    const rawBlocks = Array.isArray(obj?.content) ? obj.content : [];
    // Replace binary image payloads with compact metadata placeholders BEFORE
    // snapshotting into the text budget so base64 data never starves trailing text.
    let hadBinaryMedia = false;
    const sanitizedBlocks: unknown[] = [];
    for (const block of rawBlocks.slice(0, 256)) {
      const item = record(block);
      if (item?.type === "image") {
        hadBinaryMedia = true;
        sanitizedBlocks.push({
          type: "text",
          text: `[Image: ${inline(item.mimeType)}; binary preview unavailable]`,
        });
      } else if (item?.type === "text" && typeof item.text === "string") {
        sanitizedBlocks.push({ type: "text", text: item.text });
      }
    }
    const copy = snapshot({ content: sanitizedBlocks, details: obj?.details }, Math.floor(this.perResult / 2));
    const value = record(copy.value);
    const content: CapturedResult["content"] = [];
    for (const block of Array.isArray(value?.content) ? value.content : []) {
      const item = record(block);
      if (item?.type === "text" && typeof item.text === "string") content.push({ type: "text", text: item.text });
    }
    if (hadBinaryMedia) copy.complete = false;
    const entry = { result: { content, details: copy.complete ? value?.details : undefined }, complete: copy.complete, bytes: copy.chars * 2 + 256, revision: ++this.revision };
    if (entry.bytes > this.budget) return;
    while (this.bytes + entry.bytes > this.budget && this.entries.size) this.delete(this.entries.keys().next().value!);
    this.entries.set(id, entry); this.bytes += entry.bytes;
    this.version++;
    this.notify(id);
  }
  get(id: string): ResultCapture | undefined { return this.entries.get(id); }
  delete(id: string): void {
    const entry = this.entries.get(id);
    if (entry) {
      this.bytes -= entry.bytes;
      this.entries.delete(id);
      this.version++;
      this.notify(id);
    }
  }
  clear(): void {
    const hadEntries = this.entries.size > 0;
    if (hadEntries) this.version++;
    this.entries.clear();
    this.bytes = 0;
    if (hadEntries) this.notify(undefined);
  }
  get size(): number { return this.entries.size; }
}

export function resultText(input: unknown, limit = 65536): string {
  const blocks = record(input)?.content;
  if (!Array.isArray(blocks)) return "";
  const texts: string[] = [];
  let left = limit;
  for (const block of blocks) {
    if (left <= 0 || texts.length >= 256) break;
    const item = record(block);
    const text = item?.type === "text" ? clean(item.text, left) : item?.type === "image" ? "[Image output]" : "";
    texts.push(text); left -= text.length + 1;
  }
  return texts.join("\n");
}
