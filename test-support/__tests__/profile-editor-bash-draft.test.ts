import assert from "node:assert/strict";
import { test } from "vitest";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";

import { draftLinesStartWithBang, ProfileEditor } from "../../shared/ui/profile-editor.js";

const legacyIsBash = (lines: readonly string[]): boolean => lines.join("\n").trimStart().startsWith("!");

const CASES: string[][] = [
  [],
  [""],
  ["", ""],
  ["!"],
  ["!ls"],
  ["  !pwd"],
  ["\t!pwd"],
  ["", "   ", "!cmd"],
  ["", "  x", "!cmd"],
  ["\u3000!cmd"],
  ["\u00a0\ufeff!cmd"],
  ["text !not-bash"],
  ["   "],
  [" ", "\t", ""],
  ["$skill", "!later"],
  ["！fullwidth"],
];

test("draftLinesStartWithBang matches joined trimStart bang detection", () => {
  for (const lines of CASES) {
    assert.equal(draftLinesStartWithBang(lines), legacyIsBash(lines), JSON.stringify(lines));
  }
});

class TestProfileEditor extends ProfileEditor {}

test("ProfileEditor bash draft state follows leading bang across blank lines and spaces", () => {
  const events: boolean[] = [];
  const editor = new TestProfileEditor(
    { requestRender() {}, terminal: { columns: 80, rows: 24 } } as unknown as TUI,
    {
      borderColor: (text: string) => text,
      selectList: {
        selectedPrefix: (text: string) => text,
        selectedText: (text: string) => text,
        description: (text: string) => text,
        scrollInfo: (text: string) => text,
        noMatch: (text: string) => text,
      },
    } as EditorTheme,
    { getKeys: () => [], matches: () => false } as unknown as KeybindingsManager,
    () => ({}) as Theme,
    undefined,
    (bashMode) => events.push(bashMode),
  );

  for (const text of ["\n  \n!cmd", "  !pwd", "", "\n\nplain", "!x", "x\n!y"]) {
    editor.setText(text);
    assert.equal(editor.isBashDraft(), text.trimStart().startsWith("!"), JSON.stringify(text));
  }
  assert.deepEqual(events, [true, false, true, false]);
});
