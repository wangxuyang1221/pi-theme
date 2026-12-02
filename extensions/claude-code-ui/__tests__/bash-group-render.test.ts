import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, test } from "vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";

import type { BashGroup, BashMember } from "../../../shared/ui/bash-groups.js";
import { cleanTerminalText } from "../../../shared/ui/explore-output.js";
import { fitToWidth, normalizeWidth } from "../../../shared/ui/layout.js";
import { ToolRenderCache } from "../../../shared/ui/render-cache.js";
import type { ToolStatus } from "../../../shared/ui/tool-status.js";
import { analyzeClaudeBash, claudeCallHeading, renderClaudeBashGroup } from "../src/claude-tools.js";

const themeModule = await import(
  pathToFileURL(resolve("node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js")).href
) as { loadThemeFromPath: (path: string, mode?: "truecolor" | "256color") => Theme };

const THEME_PATH = resolve("extensions/claude-code-ui/themes/claude-code.json");
const loadTheme = (mode: "truecolor" | "256color" = "truecolor") => themeModule.loadThemeFromPath(THEME_PATH, mode);

/** Unoptimized oracle: the full-wrap implementation that existed before collapsed rows were computed lazily. */
function referenceRender(group: BashGroup, expanded: boolean, theme: Theme, availableWidth: number, expandKeys: string): string[] {
  const CONNECTOR = "  ⎿  ";
  const CONT_INDENT = "     ";
  const safeWidth = normalizeWidth(availableWidth);
  if (!safeWidth) return [];
  const out: string[] = [];
  for (const member of group.members) {
    if (member.status === "pending") continue;
    if (out.length) out.push("");
    const { body, errorLine, warning } = analyzeClaudeBash(member);
    const status: ToolStatus = errorLine?.color === "warning" ? "interrupted" : member.status;
    const cmd = cleanTerminalText(member.command || "…").replace(/\n/gu, " ");
    out.push(claudeCallHeading(theme, status, "Bash", cmd, safeWidth));
    const contentWidth = Math.max(1, safeWidth - CONT_INDENT.length);
    const visual = body.flatMap(l => wrapTextWithAnsi(l, contentWidth));
    let rows: Array<{ text: string; color: "toolOutput" | "dim" | "error" | "warning" }>;
    if (!visual.length) {
      rows = [{ text: member.status === "running" ? "Running…" : "(No output)", color: "dim" }];
    } else if (expanded || visual.length <= 5) {
      rows = visual.map(text => ({ text, color: "toolOutput" }));
    } else {
      const head = visual.slice(0, 2);
      const tail = visual.slice(-2);
      const hidden = visual.length - head.length - tail.length;
      rows = [
        ...head.map(text => ({ text, color: "toolOutput" as const })),
        { text: `… +${hidden} lines${expandKeys ? ` (${expandKeys} to expand)` : ""}`, color: "dim" },
        ...tail.map(text => ({ text, color: "toolOutput" as const })),
      ];
    }
    if (errorLine) rows.push({ text: errorLine.text, color: errorLine.color });
    rows.forEach((row, idx) => {
      const lead = idx === 0 ? CONNECTOR : CONT_INDENT;
      out.push(fitToWidth(`${theme.fg("dim", lead)}${theme.fg(row.color, row.text)}`, safeWidth, { ellipsis: "…" }));
    });
    if (warning) {
      for (const wrapped of wrapTextWithAnsi(warning, contentWidth)) {
        out.push(fitToWidth(`${CONT_INDENT}${theme.fg("warning", wrapped)}`, safeWidth));
      }
    }
  }
  return out;
}

let nextId = 0;
function makeMember(cache: ToolRenderCache, text: string | undefined, init: Partial<BashMember> = {}): BashMember {
  return {
    id: `bash-${nextId++}`,
    cache: cache.scope(),
    group: undefined!,
    command: "pnpm test",
    commandRevision: 1,
    outputRevision: 1,
    status: "completed",
    content: text === undefined ? undefined : [{ type: "text", text }],
    ...init,
  };
}

function makeGroup(members: BashMember[]): BashGroup {
  const group = { members };
  for (const member of members) member.group = group;
  return group;
}

function single(text: string | undefined, init: Partial<BashMember> = {}): BashGroup {
  return makeGroup([makeMember(new ToolRenderCache(), text, init)]);
}

function assertParity(group: BashGroup, theme: Theme, widths: readonly number[], label: string): void {
  for (const width of widths) {
    for (const expanded of [false, true]) {
      for (const keys of ["ctrl+o", ""]) {
        const expected = referenceRender(group, expanded, theme, width, keys);
        // Render twice so the cached path is compared against the oracle too.
        assert.deepEqual(renderClaudeBashGroup(group, expanded, theme, width, keys), expected, `${label} width=${width} expanded=${expanded} keys=${keys}`);
        assert.deepEqual(renderClaudeBashGroup(group, expanded, theme, width, keys), expected, `${label} cached width=${width} expanded=${expanded}`);
      }
    }
  }
}

const WIDTHS = [0, 1, 5, 6, 7, 8, 12, 40, 81] as const;

describe("Claude Bash collapsed rows match the full-wrap oracle", () => {
  const theme = loadTheme();

  test("a single 50 KB unbroken line keeps exact head, tail and hidden count", () => {
    // One-column widths make the oracle allocate 50k rows, so tiny widths use a shorter unbroken line.
    const wide = [0, 7, 8, 12, 40, 81];
    assertParity(single("x".repeat(50_000)), theme, wide, "50KB x");
    const mixed = Array.from({ length: 50_000 }, (_, i) => "ab-/{}~!"[i % 8]).join("");
    assertParity(single(mixed), theme, wide, "50KB mixed");
    assertParity(single("x".repeat(2_000)), theme, WIDTHS, "2KB x");
    const lines = renderClaudeBashGroup(single("y".repeat(50_000)), false, theme, 40, "ctrl+o");
    assert.ok(lines.some(line => line.includes(`… +${Math.ceil(50_000 / 35) - 4} lines`)), "hidden count uses visual rows");
  });

  test("boundary lines of 4, 5 and 6 visual rows collapse only past five rows", () => {
    const contentWidth = 35;
    for (const rows of [1, 4, 5, 6]) {
      for (const extra of [0, 1]) {
        const length = contentWidth * rows + extra;
        assertParity(single("z".repeat(length)), theme, [40], `one line ${length}`);
        assertParity(single(Array.from({ length: rows + extra }, (_, i) => `line ${i}`).join("\n")), theme, [40], `${rows + extra} short lines`);
      }
    }
    const collapsed = renderClaudeBashGroup(single("z".repeat(contentWidth * 6)), false, theme, 40, "ctrl+o");
    assert.ok(collapsed.some(line => line.includes("… +2 lines")));
    const shown = renderClaudeBashGroup(single("z".repeat(contentWidth * 5)), false, theme, 40, "ctrl+o");
    assert.ok(!shown.some(line => line.includes("… +")));
  });

  test("spaces, CJK, ANSI, tabs and mixed long and short lines", () => {
    const samples = [
      "word ".repeat(200),
      "中文字符".repeat(60),
      "\x1b[31mred\x1b[0m ".repeat(80),
      "\ttabbed\tvalue ".repeat(40),
      ["short", "x".repeat(120), "", "  indented " + "y".repeat(90), "tail 1", "tail 2"].join("\n"),
      ["a".repeat(36), "b b ".repeat(30), "é".repeat(70), "c".repeat(35), "d"].join("\n"),
      "trailing spaces      \n" + "q".repeat(71) + "   \nend",
    ];
    for (const [index, text] of samples.entries()) assertParity(single(text), theme, WIDTHS, `sample ${index}`);
  });

  test("seeded random bodies match the oracle", () => {
    let seed = 7;
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    const alphabet = ["a", "b", "-", " ", "  ", "中", "é", "\t", "\x1b[32m", "/", "😀"];
    for (let round = 0; round < 60; round++) {
      const lineCount = Math.floor(random() * 9);
      const lines = Array.from({ length: lineCount }, () => {
        const length = Math.floor(random() * (random() < 0.3 ? 400 : 40));
        return Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
      });
      assertParity(single(lines.join("\n")), theme, [7, 23, 40], `random ${round}`);
    }
  });

  test("empty bodies, status lines and truncation warnings", () => {
    assertParity(single(undefined), theme, [40], "no content");
    assertParity(single(undefined, { status: "running" }), theme, [40], "running");
    assertParity(single("(no output)"), theme, [40], "sentinel");
    assertParity(single("x".repeat(400) + "\n\nCommand exited with code 2", { status: "failed" }), theme, [40, 7], "exit code");
    assertParity(single("partial\n\nCommand aborted", { status: "failed" }), theme, [40], "aborted");
    assertParity(single("w".repeat(300) + "\n\nCommand timed out after 5 seconds", { status: "failed" }), theme, [40], "timeout");
    assertParity(single("oops", { status: "failed" }), theme, [40], "generic failure");
    assertParity(single("p".repeat(500) + "\n[Showing lines 1-10]", {
      details: { fullOutputPath: "/tmp/full-output.log" } as BashMember["details"],
    }), theme, [40, 12], "warning");
  });

  test("multi-member groups", () => {
    const cache = new ToolRenderCache();
    const group = makeGroup([
      makeMember(cache, "k".repeat(10_000)),
      makeMember(cache, undefined, { status: "pending" }),
      makeMember(cache, "one\ntwo\nthree"),
      makeMember(cache, "bad\n\nCommand exited with code 1", { status: "failed" }),
      makeMember(cache, undefined, { status: "running" }),
    ]);
    assertParity(group, theme, WIDTHS, "group");
  });
});

describe("Claude Bash member render cache", () => {
  const theme = loadTheme();

  function setup() {
    const cache = new ToolRenderCache();
    const members = [1, 2, 3, 4].map(i => makeMember(cache, `member ${i}\n${"o".repeat(200 * i)}`));
    return { cache, members, group: makeGroup(members) };
  }

  function measure(cache: ToolRenderCache, run: () => void): { hits: number; misses: number } {
    const before = cache.stats().layouts;
    run();
    const after = cache.stats().layouts;
    return { hits: after.hits - before.hits, misses: after.misses - before.misses };
  }

  test("streaming the last member reuses the three unchanged members", () => {
    const { cache, members, group } = setup();
    renderClaudeBashGroup(group, true, theme, 80, "ctrl+o");
    for (let chunk = 1; chunk <= 3; chunk++) {
      const last = members[3]!;
      last.content = [{ type: "text", text: `${last.content![0]!.text}\nchunk ${chunk}` }];
      last.outputRevision++;
      let out: string[] = [];
      assert.deepEqual(measure(cache, () => { out = renderClaudeBashGroup(group, true, theme, 80, "ctrl+o"); }), { hits: 3, misses: 1 });
      assert.deepEqual(out, referenceRender(group, true, theme, 80, "ctrl+o"));
    }
  });

  const invalidations: Array<{ name: string; misses: number; mutate: (members: BashMember[]) => void; args?: [boolean, number, string] }> = [
    { name: "expanded", misses: 4, mutate: () => {}, args: [false, 80, "ctrl+o"] },
    { name: "width", misses: 4, mutate: () => {}, args: [true, 61, "ctrl+o"] },
    { name: "expandKeys", misses: 4, mutate: () => {}, args: [true, 80, "ctrl+e"] },
    { name: "status", misses: 1, mutate: members => { members[1]!.status = "failed"; } },
    { name: "command", misses: 1, mutate: members => { members[0]!.command = "pnpm run check"; members[0]!.commandRevision++; } },
    {
      name: "outputRevision",
      misses: 1,
      mutate: members => { members[2]!.content = [{ type: "text", text: "replaced" }]; members[2]!.outputRevision++; },
    },
    {
      name: "details",
      misses: 1,
      mutate: members => { members[1]!.details = { fullOutputPath: "/tmp/bash.log" } as BashMember["details"]; },
    },
  ];

  test.each(invalidations)("changing $name re-renders only the affected members", ({ misses, mutate, args = [true, 80, "ctrl+o"] }) => {
    const { cache, members, group } = setup();
    renderClaudeBashGroup(group, true, theme, 80, "ctrl+o");
    mutate(members);
    let out: string[] = [];
    assert.deepEqual(measure(cache, () => { out = renderClaudeBashGroup(group, args[0], theme, args[1], args[2]); }).misses, misses);
    assert.deepEqual(out, referenceRender(group, args[0], theme, args[1], args[2]));
  });
});

describe("Claude Bash cached rows follow every theme color", () => {
  const tokens = ["accent", "success", "error", "warning", "text", "dim", "toolOutput"] as const;
  const modes = ["truecolor", "256color"] as const;
  const cases = modes.flatMap(mode => tokens
    // Truecolor draws the running dot and tool name with fixed Claude RGB values.
    .filter(token => !(mode === "truecolor" && token === "accent"))
    .map(token => ({ mode, token })));

  function buildGroup(cache: ToolRenderCache): BashGroup {
    return makeGroup([
      makeMember(cache, undefined, { status: "running" }),
      makeMember(cache, Array.from({ length: 12 }, (_, i) => `row ${i}`).join("\n")),
      makeMember(cache, "bad\n\nCommand exited with code 3", { status: "failed" }),
      makeMember(cache, "partial\n\nCommand aborted", {
        status: "failed",
        details: { fullOutputPath: "/tmp/aborted.log" } as BashMember["details"],
      }),
    ]);
  }

  test.each(cases)("$mode $token", ({ mode, token }) => {
    const directory = mkdtempSync(join(tmpdir(), "claude-bash-theme-"));
    const file = join(directory, "theme.json");
    const palette = JSON.parse(readFileSync(THEME_PATH, "utf8"));
    const recolor = (color: string) => {
      palette.colors[token] = color;
      writeFileSync(file, JSON.stringify(palette));
      return themeModule.loadThemeFromPath(file, mode);
    };
    try {
      const mounted = buildGroup(new ToolRenderCache());
      const red = recolor("#ff0000");
      const before = renderClaudeBashGroup(mounted, false, red, 60, "ctrl+o");
      const green = recolor("#00ff00");
      const after = renderClaudeBashGroup(mounted, false, green, 60, "ctrl+o");
      const fresh = renderClaudeBashGroup(buildGroup(new ToolRenderCache()), false, green, 60, "ctrl+o");
      assert.notDeepEqual(after, before, `${token} must affect the rendered rows`);
      assert.deepEqual(after, fresh);
      assert.deepEqual(after, referenceRender(mounted, false, green, 60, "ctrl+o"));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
