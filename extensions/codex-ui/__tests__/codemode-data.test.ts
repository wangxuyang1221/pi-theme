import assert from "node:assert/strict";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { test } from "vitest";
import { ResultCache, snapshot } from "../../../shared/ui/codemode-data.js";

const unicodePrefix = "中文前缀😀\uD800a\uDC00b";

function collectGarbage(): () => void {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  return () => { gc(); gc(); };
}

test("snapshot keeps exact UTF-16 code units for CJK, emoji and lone surrogates when it clips large strings", () => {
  const input = unicodePrefix + "\uD83D\uDE00".repeat(4096);
  for (const max of [unicodePrefix.length, unicodePrefix.length + 1, 4096]) {
    const copy = snapshot(input, max);
    assert.equal(copy.value, input.slice(0, max));
    assert.equal(copy.complete, false);
    assert.equal(copy.chars, max);
  }
  // Cutting in the middle of a surrogate pair keeps the lone high surrogate.
  assert.equal((snapshot(input, unicodePrefix.length + 1).value as string).at(-1), "\uD83D");
  const whole = snapshot(unicodePrefix, 64);
  assert.equal(whole.value, unicodePrefix);
  assert.equal(whole.complete, true);
});

test("snapshot still redacts secret keys and bounds nested clipped strings", () => {
  const big = unicodePrefix + "x".repeat(8192);
  const copy = snapshot({ apiKey: big, nested: { text: big } }, 1024, true);
  const value = copy.value as { apiKey: string; nested: { text: string } };
  assert.equal(value.apiKey, "[redacted]");
  assert.equal(value.nested.text, big.slice(0, value.nested.text.length));
  assert.ok(value.nested.text.length > unicodePrefix.length && value.nested.text.length < 1024);
  assert.equal(copy.complete, false);
});

test("result cache evicts oldest entries while keeping exact clipped previews", () => {
  const perResult = 4096, entryBytes = (perResult / 2) * 2 + 256;
  const cache = new ResultCache(entryBytes * 3, perResult);
  const texts = Array.from({ length: 5 }, (_, i) => `${i}${unicodePrefix}${"\uDBFF".repeat(1 << 14)}`);
  for (const [i, text] of texts.entries()) cache.set(`r${i}`, { content: [{ type: "text", text }] });
  assert.equal(cache.size, 3);
  assert.equal(cache.get("r0"), undefined);
  assert.equal(cache.get("r1"), undefined);
  for (const i of [2, 3, 4]) {
    const entry = cache.get(`r${i}`)!;
    assert.equal(entry.complete, false);
    const preview = entry.result.content[0]!.text;
    assert.equal(preview, texts[i]!.slice(0, preview.length));
    assert.ok(preview.length > 1024);
  }
});

test("clipped result previews do not pin their large source strings after GC", () => {
  const gc = collectGarbage();
  const count = 24, sourceChars = 1 << 20;
  const cache = new ResultCache(16 * 1024 * 1024, 64 * 1024);
  gc();
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < count; i++) {
    // Distinct sources so every preview would pin its own 1 MiB backing store.
    const source = `${String.fromCharCode(65 + i)}${i}` + "x".repeat(sourceChars);
    cache.set(`r${i}`, { content: [{ type: "text", text: source }] });
  }
  gc();
  const retained = process.memoryUsage().heapUsed - before;
  assert.equal(cache.size, count);
  for (let i = 0; i < count; i++) assert.ok(cache.get(`r${i}`)!.result.content[0]!.text.startsWith(`${String.fromCharCode(65 + i)}${i}`));
  // Pinned sources would retain about count MiB; detached previews retain about count * 32 KiB.
  assert.ok(retained < 8 * 1024 * 1024, `retained ${(retained / 1024 / 1024).toFixed(1)} MiB`);
});
