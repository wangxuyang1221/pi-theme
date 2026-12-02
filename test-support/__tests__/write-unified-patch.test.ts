import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { test } from "vitest";
import { generateUnifiedPatch } from "@earendil-works/pi-coding-agent";

import { sanitizeDiffSource } from "../../shared/ui/diff-source.js";
import { parseUnifiedPatch } from "../../shared/ui/native-tools.js";
import { buildWriteUnifiedPatch } from "../../shared/ui/write-patch.js";

// The host's own jsdiff build, used as an independent patch applier.
const requireFromHost = createRequire(realpathSync(resolve("node_modules/@earendil-works/pi-coding-agent/package.json")));
const jsdiff = requireFromHost("diff") as { applyPatch(source: string, patch: string): string | false };

const PATH = "src/sample.ts";
const CONTEXT = 4;

function splitTokens(text: string): string[] {
  const tokens: string[] = [];
  let start = 0;
  while (start < text.length) {
    const lineFeed = text.indexOf("\n", start);
    if (lineFeed === -1) {
      tokens.push(text.slice(start));
      break;
    }
    tokens.push(text.slice(start, lineFeed + 1));
    start = lineFeed + 1;
  }
  return tokens;
}

interface PatchStats { added: number; removed: number; hunks: number }

/** Strictly apply a single-file unified patch, validating headers, hunk ranges, context, and hunk shape. */
function applyStrict(oldText: string, patch: string): { text: string; stats: PatchStats } {
  const lines = patch.split("\n");
  assert.equal(lines.pop(), "", "patch must end with a line feed");
  assert.equal(lines[0], `--- ${PATH}`, "old file header");
  assert.equal(lines[1], `+++ ${PATH}`, "new file header");
  const oldTokens = splitTokens(oldText);
  const output: string[] = [];
  const stats: PatchStats = { added: 0, removed: 0, hunks: 0 };
  let cursor = 0;
  let index = 2;
  while (index < lines.length) {
    const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/u.exec(lines[index]!);
    assert.ok(header, `hunk header expected at patch line ${index + 1}: ${JSON.stringify(lines[index])}`);
    const [oldStart, oldCount, newStart, newCount] = header.slice(1).map(Number) as [number, number, number, number];
    const oldIndex = oldCount === 0 ? oldStart : oldStart - 1;
    assert.ok(oldIndex >= cursor, "hunks must be ordered and disjoint");
    while (cursor < oldIndex) output.push(oldTokens[cursor++]!);
    assert.equal(output.length, newCount === 0 ? newStart : newStart - 1, "new start must match applied position");
    stats.hunks++;
    index++;
    const markers: string[] = [];
    let seenOld = 0;
    let seenNew = 0;
    while (index < lines.length && !lines[index]!.startsWith("@@ ")) {
      const line = lines[index]!;
      const missingNewline = lines[index + 1] === "\\ No newline at end of file";
      const token = line.slice(1) + (missingNewline ? "" : "\n");
      const marker = line[0];
      markers.push(marker ?? "");
      if (marker === " " || marker === "-") {
        assert.equal(oldTokens[cursor], token, `old line ${cursor + 1} must match ${marker === " " ? "context" : "removal"}`);
        cursor++;
        seenOld++;
        if (marker === " ") {
          output.push(token);
          seenNew++;
        } else stats.removed++;
      } else if (marker === "+") {
        output.push(token);
        seenNew++;
        stats.added++;
      } else assert.fail(`unexpected patch line ${JSON.stringify(line)}`);
      index += missingNewline ? 2 : 1;
    }
    assert.equal(seenOld, oldCount, "old line count in hunk header");
    assert.equal(seenNew, newCount, "new line count in hunk header");
    assertHunkShape(markers);
  }
  while (cursor < oldTokens.length) output.push(oldTokens[cursor++]!);
  return { text: output.join(""), stats };
}

/** Hunks carry at most CONTEXT lines on each edge and merge interior context runs of at most 2 * CONTEXT. */
function assertHunkShape(markers: readonly string[]): void {
  assert.ok(markers.some((marker) => marker !== " "), "hunk must contain a change");
  const runs: number[] = [];
  let run = 0;
  for (const marker of markers) {
    if (marker === " ") run++;
    else {
      runs.push(run);
      run = 0;
    }
  }
  runs.push(run);
  assert.ok(runs[0]! <= CONTEXT, "leading context is bounded");
  assert.ok(runs.at(-1)! <= CONTEXT, "trailing context is bounded");
  for (const interior of runs.slice(1, -1)) assert.ok(interior <= CONTEXT * 2, "interior context is merged only when short");
}

/** Every parsed display line must point at the right source line with the right text. */
function assertDisplayParse(oldText: string, newText: string, patch: string, stats: PatchStats): void {
  const display = (token: string | undefined): string => sanitizeDiffSource((token ?? "").replace(/\n$/u, ""));
  const oldTokens = splitTokens(oldText);
  const newTokens = splitTokens(newText);
  const parsed = parseUnifiedPatch(patch);
  let added = 0;
  let removed = 0;
  for (const line of parsed) {
    if (line.kind === "hunk") continue;
    assert.ok(line.lineNumber !== undefined && line.lineNumber >= 1, "parsed line numbers are 1-based");
    if (line.kind === "removed") {
      removed++;
      assert.equal(line.text, display(oldTokens[line.lineNumber - 1]), `removed line ${line.lineNumber}`);
    } else {
      if (line.kind === "added") added++;
      assert.equal(line.text, display(newTokens[line.lineNumber - 1]), `${line.kind} line ${line.lineNumber}`);
    }
  }
  assert.equal(added, stats.added, "parsed added count");
  assert.equal(removed, stats.removed, "parsed removed count");
  assert.equal(parsed.filter((line) => line.kind === "hunk").length, Math.max(0, stats.hunks - 1), "hunk separators");
}

function verify(oldText: string, newText: string): { patch: string; stats: PatchStats } {
  const patch = buildWriteUnifiedPatch(PATH, oldText, newText);
  const { text, stats } = applyStrict(oldText, patch);
  assert.equal(text, newText, "strictly applied patch must reconstruct the new text");
  assert.equal(jsdiff.applyPatch(oldText, patch), newText, "jsdiff must apply the patch exactly");
  assertDisplayParse(oldText, newText, patch, stats);
  return { patch, stats };
}

function lines(count: number, render: (index: number) => string, eol = "\n"): string {
  let text = "";
  for (let index = 0; index < count; index++) text += render(index) + eol;
  return text;
}

function refactor(sharedEvery: (index: number) => boolean, eol = "\n"): { oldText: string; newText: string; shared: number } {
  let shared = 0;
  const oldText = lines(1800, (index) => `  const value${index} = compute(${index});`, eol);
  const newText = lines(1800, (index) => {
    if (sharedEvery(index)) {
      shared++;
      return `  const value${index} = compute(${index});`;
    }
    return `  let renamed${index} = await fetchValue("${index}");`;
  }, eol);
  return { oldText, newText, shared };
}

test("full rewrite of an 1,800-line file reconstructs exactly", () => {
  const oldText = lines(1800, (index) => `export const old${index} = ${index};`);
  const newText = lines(1800, (index) => `export let fresh${index} = "${index}";`);
  const { stats } = verify(oldText, newText);
  assert.deepEqual(stats, { added: 1800, removed: 1800, hunks: 1 });
});

test("30% and 50% shared refactors keep every shared line as context", () => {
  for (const [label, keep] of [["30%", (index: number) => index % 10 < 3], ["50%", (index: number) => index % 2 === 0]] as const) {
    const { oldText, newText, shared } = refactor(keep);
    const { stats } = verify(oldText, newText);
    assert.equal(stats.removed, 1800 - shared, `${label} removed count`);
    assert.equal(stats.added, 1800 - shared, `${label} added count`);
  }
});

test("ordinary edits are bit-for-bit identical to generateUnifiedPatch", () => {
  const base = lines(1800, (index) => `line ${index}`);
  const tokens = splitTokens(base);
  const single = [...tokens];
  single[900] = "line 900 edited\n";
  // Several nearby edits whose changed region stays within the host-delegation bounds.
  const nearby = [...tokens];
  nearby.splice(400, 2, "inserted a\n", "inserted b\n", "inserted c\n");
  nearby.splice(420, 30);
  nearby[460] = "nearby edit\n";
  for (const edited of [single.join(""), nearby.join("")]) {
    const patch = buildWriteUnifiedPatch(PATH, base, edited);
    assert.equal(patch, generateUnifiedPatch(PATH, base, edited));
    verify(base, edited);
  }
});

test("empty, identical, and whole-file add or delete match generateUnifiedPatch", () => {
  const content = lines(1800, (index) => `row ${index}`);
  for (const [oldText, newText] of [["", content], [content, ""], [content, content], ["", ""], ["", "x"], ["x", ""]] as const) {
    assert.equal(buildWriteUnifiedPatch(PATH, oldText, newText), generateUnifiedPatch(PATH, oldText, newText));
  }
  const added = verify("", content);
  assert.match(added.patch, /^--- src\/sample\.ts\n\+\+\+ src\/sample\.ts\n@@ -0,0 \+1,1800 @@\n/u);
  assert.deepEqual(added.stats, { added: 1800, removed: 0, hunks: 1 });
  const deleted = verify(content, "");
  assert.match(deleted.patch, /\n@@ -1,1800 \+0,0 @@\n/u);
  assert.equal(buildWriteUnifiedPatch(PATH, content, content), `--- ${PATH}\n+++ ${PATH}\n`);
});

test("CRLF line endings survive large rewrites and line-ending conversions", () => {
  const { oldText, newText, shared } = refactor((index) => index % 2 === 0, "\r\n");
  const { stats } = verify(oldText, newText);
  assert.equal(stats.removed, 1800 - shared);
  const lf = lines(1800, (index) => `entry ${index}`);
  const crlf = lines(1800, (index) => `entry ${index}`, "\r\n");
  assert.deepEqual(verify(lf, crlf).stats, { added: 1800, removed: 1800, hunks: 1 });
  const mixed = lf.replace(/entry 7(\d)\n/gu, "entry 7$1\r\n");
  verify(crlf, mixed);
  const smallCrlfEdit = crlf.replace("entry 5\r\n", "entry five\r\n");
  assert.equal(buildWriteUnifiedPatch(PATH, crlf, smallCrlfEdit), generateUnifiedPatch(PATH, crlf, smallCrlfEdit));
});

test("missing trailing newlines on either side are marked exactly", () => {
  const { oldText, newText } = refactor((index) => index % 3 === 0);
  const trimmedOld = oldText.slice(0, -1);
  const trimmedNew = newText.slice(0, -1);
  for (const [before, after] of [[trimmedOld, newText], [oldText, trimmedNew], [trimmedOld, trimmedNew]] as const) {
    const { patch } = verify(before, after);
    assert.match(patch, /\n\\ No newline at end of file\n/u);
  }
  // Only the final newline differs: the single changed line goes through the host for identical output.
  assert.equal(buildWriteUnifiedPatch(PATH, oldText, trimmedOld), generateUnifiedPatch(PATH, oldText, trimmedOld));
  // A shared last line without a newline stays context in a large rewrite.
  const sharedTail = `${lines(900, (index) => `a${index}`)}last`;
  const rewrittenTail = `${lines(900, (index) => `b${index}`)}last`;
  const { patch } = verify(sharedTail, rewrittenTail);
  assert.ok(patch.endsWith(" last\n\\ No newline at end of file\n"));
});

test("repetitive template files with head and tail edits stay as small hunks", () => {
  const block = ["  {", "    name: \"item\",", "    value: 0,", "    enabled: true,", "  },"];
  const template = lines(1800, (index) => block[index % block.length]!);
  const tokens = splitTokens(template);
  const modified = [...tokens];
  modified[1] = "    name: \"first\",\n";
  modified[1797] = "    enabled: false,\n";
  const modifiedResult = verify(template, modified.join(""));
  assert.deepEqual(modifiedResult.stats, { added: 2, removed: 2, hunks: 2 });

  const shifted = ["// header\n", "// generated\n", "// do not edit\n", ...tokens.slice(0, -2)];
  shifted[700] = "    value: 42,\n";
  const shiftedResult = verify(template, shifted.join(""));
  assert.ok(shiftedResult.stats.added <= 4 && shiftedResult.stats.removed <= 3, JSON.stringify(shiftedResult.stats));
  assert.ok(shiftedResult.stats.hunks <= 3, JSON.stringify(shiftedResult.stats));
});

test("repetitive JSON array changing one field per object matches host diff counts", () => {
  const makeObjects = (enabled: boolean) =>
    "[\n"
    + Array.from({ length: 40 }, (_, i) => [
      "  {",
      "    \"kind\": \"feature\",",
      "    \"owner\": \"ui\",",
      "    \"priority\": 1,",
      `    "enabled": ${enabled},`,
      "    \"notes\": \"shared\"",
      `  }${i < 39 ? "," : ""}`,
    ].join("\n")).join("\n")
    + "\n]\n";
  const oldJson = makeObjects(true);
  const newJson = makeObjects(false);
  const hostParsed = parseUnifiedPatch(generateUnifiedPatch("config.json", oldJson, newJson));
  const hostAdded = hostParsed.filter(l => l.kind === "added").length;
  const hostRemoved = hostParsed.filter(l => l.kind === "removed").length;
  const result = verify(oldJson, newJson);
  assert.deepEqual(result.stats, { added: 40, removed: 40, hunks: result.stats.hunks });
  assert.equal(result.stats.added, hostAdded);
  assert.equal(result.stats.removed, hostRemoved);
});

test("asymmetric 14-vs-3986 rewrite and large repetitive fallback stay exact without quadratic trace memory", () => {
  const oldSmall = Array.from({ length: 14 }, (_, i) => (i % 2 === 0 && i < 12 ? "" : `old_${i}`)).join("\n") + "\n";
  const newHuge = Array.from({ length: 3986 }, (_, i) => (i % 600 === 0 && i < 3600 ? "" : `new_${i}`)).join("\n") + "\n";
  const asym = verify(oldSmall, newHuge);
  assert.equal(asym.stats.added, 3980);
  assert.equal(asym.stats.removed, 8);

  // Exercise linear-space Myers midpoint fallback: >80k area, D > 256, repetitive alphabet with no unique/low-freq anchors.
  const repOld = Array.from({ length: 600 }, (_, i) => `row_${i % 10}`).join("\n") + "\n";
  const repNew = Array.from({ length: 600 }, (_, i) => (i % 2 === 0 ? `row_${i % 10}` : `alt_${i % 10}`)).join("\n") + "\n";
  const hostParsed = parseUnifiedPatch(generateUnifiedPatch("rep.txt", repOld, repNew));
  const rep = verify(repOld, repNew);
  assert.equal(rep.stats.added, hostParsed.filter(l => l.kind === "added").length);
  assert.equal(rep.stats.removed, hostParsed.filter(l => l.kind === "removed").length);
});

test("randomized large edits always produce strictly valid patches", () => {
  let seed = 0x2f6e2b1;
  const random = (limit: number): number => {
    seed = (seed * 1_103_515_245 + 12_345) >>> 0;
    return seed % limit;
  };
  for (let round = 0; round < 60; round++) {
    const alphabet = [3, 12, 60, 400, 5000][round % 5]!;
    const eol = round % 7 === 0 ? "\r\n" : "\n";
    const oldCount = 400 + random(1400);
    const oldLines = Array.from({ length: oldCount }, () => `token ${random(alphabet)}${eol}`);
    const newLines: string[] = [];
    for (const line of oldLines) {
      const action = random(10);
      if (action < 3) continue;
      if (action < 6) newLines.push(`token ${random(alphabet)}${eol}`);
      else newLines.push(line);
      if (random(8) === 0) newLines.push(`fresh ${random(alphabet * 2)}${eol}`);
    }
    let oldText = oldLines.join("");
    let newText = newLines.join("");
    if (round % 4 === 1) oldText = oldText.slice(0, -eol.length);
    if (round % 4 === 2) newText = newText.slice(0, -eol.length);
    verify(oldText, newText);
  }
});
