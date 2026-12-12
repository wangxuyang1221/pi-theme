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
