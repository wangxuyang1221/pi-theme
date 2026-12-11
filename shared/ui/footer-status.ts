import { stripTerminalSequences } from "@earendil-works/pi-tui";

function isLeadingStatusDelimiter(code: number): boolean {
  return (
    code === 0x2e // .
    || code === 0x7c // |
    || code === 0x00b7 // ·
    || code === 0x22c5 // ⋅
    || code === 0x2219 // ∙
    || code === 0x2502 // │
  );
}

export function sanitizeStatus(raw: string): string {
  const stripped = stripTerminalSequences(raw);
  const len = stripped.length;
  if (len === 0) return "";
  // Fast path: trimmed printable ASCII without runs of whitespace or leading separator glyphs.
  const first = stripped.charCodeAt(0);
  const last = stripped.charCodeAt(len - 1);
  if (first > 0x20 && first <= 0x7e && last > 0x20 && last <= 0x7e && !isLeadingStatusDelimiter(first)) {
    let clean = true;
    let prevSpace = false;
    for (let i = 1; i < len; i++) {
      const c = stripped.charCodeAt(i);
      if (c < 0x20 || c > 0x7e) {
        clean = false;
        break;
      }
      if (c === 0x20) {
        if (prevSpace) {
          clean = false;
          break;
        }
        prevSpace = true;
      } else {
        prevSpace = false;
      }
    }
    if (clean) return stripped;
  }

  return stripped
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^(?:[.·⋅∙│|]\s*)+/u, "");
}
