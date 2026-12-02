import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
  INLINE_SKILLS_PROBE,
  paintEditorFrameMentions,
  paintLineSpans,
  type InlineSkillsHandle,
  type InlineSkillsProbePayload,
  type MentionSpan,
} from "../../../shared/ui/skill-mentions.js";
import { getActiveTriggerContext, hasMentionSigil } from "../src/grammar.js";
import inlineSkillsExtension from "../src/index.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, statSync: vi.fn(actual.statSync) };
});

const statSyncMock = vi.mocked(fs.statSync);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function writeSkillFile(file: string, name: string, extraFrontmatter = ""): void {
  fs.writeFileSync(file, `---\nname: ${name}\ndescription: Description for ${name}\n${extraFrontmatter}---\n\nBody.\n`, "utf8");
}

function bootHandle(): { handle: InlineSkillsHandle; getCommandsCalls: () => number; skillFile: string } {
  const root = fs.mkdtempSync(join(tmpdir(), "pi-inline-fast-"));
  tempDirs.push(root);
  fs.mkdirSync(join(root, "my-skill"), { recursive: true });
  const skillFile = join(root, "my-skill", "SKILL.md");
  writeSkillFile(skillFile, "my-skill");

  const busListeners = new Map<string, Array<(payload: unknown) => void>>();
  let calls = 0;
  const fakePi = {
    events: {
      emit: (channel: string, payload: unknown) => {
        for (const fn of busListeners.get(channel) ?? []) fn(payload);
      },
      on: (channel: string, fn: (payload: unknown) => void) => {
        busListeners.set(channel, [...(busListeners.get(channel) ?? []), fn]);
        return () => {};
      },
    },
    on: () => () => {},
    appendEntry: () => {},
    registerEntryRenderer: () => {},
    registerMarkdownTransformer: () => {},
    registerCommand: () => {},
    getCommands: () => {
      calls++;
      return [
        {
          name: "skill:my-skill",
          source: "skill",
          description: "Description for my-skill",
          sourceInfo: { path: skillFile, scope: "project" },
        },
      ];
    },
  } as any;

  inlineSkillsExtension(fakePi);
  const probe: InlineSkillsProbePayload = { protocol: 1 };
  fakePi.events.emit(INLINE_SKILLS_PROBE, probe);
  expect(probe.handle).toBeDefined();
  return { handle: probe.handle!, getCommandsCalls: () => calls, skillFile };
}

describe("inline-skills sigil fast path", () => {
  beforeEach(() => {
    statSyncMock.mockClear();
  });

  test("hasMentionSigil accepts only committed-mention sigils", () => {
    expect(hasMentionSigil("use $my-skill")).toBe(true);
    expect(hasMentionSigil("使用＄my-skill")).toBe(true);
    expect(hasMentionSigil("使用￥my-skill")).toBe(false);
    expect(hasMentionSigil("plain text without sigil")).toBe(false);
    expect(hasMentionSigil("")).toBe(false);
  });

  test("handle.findMentions skips catalog snapshot and statSync for drafts without a sigil", () => {
    const { handle, getCommandsCalls } = bootHandle();
    statSyncMock.mockClear();

    for (const text of ["plain text without sigil", "", "多行\n草稿 ￥my-skill", "!ls -la"]) {
      expect(handle.findMentions(text)).toEqual([]);
    }
    expect(getCommandsCalls()).toBe(0);
    expect(statSyncMock).not.toHaveBeenCalled();
  });

  test("handle.findMentions with a sigil still snapshots fresh frontmatter on every call", () => {
    const { handle, getCommandsCalls, skillFile } = bootHandle();
    statSyncMock.mockClear();

    expect(handle.findMentions("use $my-skill")).toEqual([{ start: 4, end: 13, name: "my-skill", manualOnly: false }]);
    expect(getCommandsCalls()).toBe(1);
    expect(statSyncMock).toHaveBeenCalledWith(skillFile);

    writeSkillFile(skillFile, "my-skill", "disable-model-invocation: true\n");
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(skillFile, later, later);

    expect(handle.findMentions("use ＄my-skill")).toEqual([{ start: 4, end: 13, name: "my-skill", manualOnly: true }]);
    expect(getCommandsCalls()).toBe(2);
  });
});

describe("getActiveTriggerContext per-line sigil probe", () => {
  test("returns null for lines without a sigil before the cursor, even when other lines have one", () => {
    expect(getActiveTriggerContext(["plain text"], 0, 10)).toBeNull();
    expect(getActiveTriggerContext(["$my-skill", "plain"], 1, 5)).toBeNull();
    // Sigil after the cursor does not count.
    expect(getActiveTriggerContext(["ab $my"], 0, 2)).toBeNull();
    expect(getActiveTriggerContext([], 0, 0)).toBeNull();
    expect(getActiveTriggerContext([""], 0, 0)).toBeNull();
  });

  test("keeps $, ＄, and ￥ trigger contexts unchanged", () => {
    expect(getActiveTriggerContext(["use $my"], 0, 7)).toMatchObject({
      sigil: "$",
      sigilCol: 4,
      query: "my",
      prefix: "$my",
      beforeSigil: "use ",
      leftIsCjkLetter: false,
      needsSupplementalTrigger: false,
    });
    expect(getActiveTriggerContext(["first", "使用＄my"], 1, 5)).toMatchObject({
      sigil: "＄",
      sigilCol: 2,
      query: "my",
      leftIsCjkLetter: true,
      needsSupplementalTrigger: true,
    });
    expect(getActiveTriggerContext(["￥"], 0, 1)).toMatchObject({ sigil: "￥", sigilCol: 0, query: "" });
  });

  test("still honours bang drafts, fenced code, inline code, and left boundaries", () => {
    expect(getActiveTriggerContext(["  ", " !echo $my"], 1, 10)).toBeNull();
    expect(getActiveTriggerContext(["```sh", "echo $my"], 1, 8)).toBeNull();
    expect(getActiveTriggerContext(["```sh", "echo", "```", "use $my"], 3, 7)).toMatchObject({ sigil: "$", sigilCol: 4 });
    expect(getActiveTriggerContext(["see `$my` here"], 0, 8)).toBeNull();
    expect(getActiveTriggerContext(["PATH=$my"], 0, 8)).toBeNull();
    expect(getActiveTriggerContext(["https://x.dev/$my"], 0, 17)).toBeNull();
  });
});

describe("paintEditorFrameMentions row fast path", () => {
  const paintSeq = { open: "\x1b[38;2;1;2;3m", close: "\x1b[39m" };

  test("leaves rows without mentions byte-identical (including cursor APC) and paints mention rows as before", () => {
    const logicalLines = ["plain line", "use $my-skill"];
    const cursorRow = "  plain\x1b_pi:c\x07\x1b_pi:fc\x07 \x1b_pi:/fc\x07line  ";
    const mentionRow = "  use $my-skill  ";
    const lines = ["top", cursorRow, mentionRow, "bottom"];
    const mentions: MentionSpan[] = [{ start: 15, end: 24, name: "my-skill", manualOnly: false }];

    const out = paintEditorFrameMentions({
      lines,
      bottomBorderIndex: 3,
      hiddenAbove: 0,
      paddingX: 2,
      logicalLines,
      visualLines: [
        { logicalLine: 0, startCol: 0, length: 10 },
        { logicalLine: 1, startCol: 0, length: 13 },
      ],
      mentions,
      paintSeq,
    });

    expect(out[0]).toBe("top");
    expect(out[1]).toBe(cursorRow);
    expect(out[3]).toBe("bottom");
    expect(out[2]).toBe(paintLineSpans(mentionRow, [{ start: 6, end: 15, ...paintSeq }]));
    expect(stripTerminalSequences(out[2]!)).toBe(mentionRow);
  });

  test("still skips mention rows whose rendered text does not match the logical slice", () => {
    const out = paintEditorFrameMentions({
      lines: ["top", "  other text  ", "bottom"],
      bottomBorderIndex: 2,
      hiddenAbove: 0,
      paddingX: 2,
      logicalLines: ["$my-skill"],
      visualLines: [{ logicalLine: 0, startCol: 0, length: 9 }],
      mentions: [{ start: 0, end: 9, name: "my-skill", manualOnly: false }],
      paintSeq,
    });
    expect(out[1]).toBe("  other text  ");
  });
});
