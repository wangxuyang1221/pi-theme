import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { fauxAssistantMessage, fauxProvider, type Message } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, Editor, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { withEnv } from "../../../test-support/env.js";
import {
  paintEditorFrameMentions,
  paintLineSpans,
  readEditorVisualLines,
  resolveMentionPaintSequences,
  type ComposerStyle,
  type InlineSkillsHandle,
} from "../../../shared/ui/skill-mentions.js";
import { createActiveSkillsBarComponent } from "../src/bar.js";
import inlineSkillsExtension from "../src/index.js";
import { createAutocompleteController } from "../src/provider.js";
import { ACTIVATION_ENTRY_TYPE, registerInlineSkillsRuntime, type ActivationEntryV1 } from "../src/runtime.js";
import { StockInlineSkillsEditor } from "../src/stock-editor.js";
import { registerInlineSkillsTranscript } from "../src/transcript.js";
import { SkillCatalog } from "../src/catalog.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSkill(root: string, name: string, body: string, extraFrontmatter = ""): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  writeFileSync(
    file,
    `---\nname: ${name}\ndescription: Description for ${name}\n${extraFrontmatter}---\n\n${body}\n`,
    "utf8",
  );
  return file;
}

function extractText(msg: Message | undefined): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("inline-skills runtime with real Pi AgentSession", () => {
  test("injects deduplicated multi-skill blocks with dirname(path) baseDir and keeps stored user text clean", async () => {
    const root = createTempDir("pi-inline-runtime-");
    const skillsDir = join(root, "skills");
    const sessionDir = join(root, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    writeSkill(skillsDir, "log-analyzer", "Analyze logs carefully.");
    writeSkill(skillsDir, "report-gen", "Write report cleanly.");

    const seenRequests: Message[][] = [];
    const faux = fauxProvider({
      api: "inline-test-api",
      provider: "inline-test",
      models: [{ id: "test-model" }],
    });
    faux.setResponses(
      Array.from({ length: 10 }, () => async (context) => {
        seenRequests.push(context.messages);
        return fauxAssistantMessage("OK");
      }),
    );

    const registerFaux: ExtensionFactory = (pi) => {
      pi.registerProvider(faux.provider);
    };

    const resourceLoader = new DefaultResourceLoader({
      cwd: root,
      agentDir: join(root, "agent"),
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noThemes: true,
      noContextFiles: true,
      noPromptTemplates: true,
      additionalSkillPaths: [skillsDir],
      extensionFactories: [registerFaux, inlineSkillsExtension],
    });
    await resourceLoader.reload();

    const sessionManager = SessionManager.create(root, sessionDir);
    const { session } = await createAgentSession({
      cwd: root,
      agentDir: join(root, "agent"),
      model: faux.getModel(),
      thinkingLevel: "off",
      resourceLoader,
      sessionManager,
      settingsManager: SettingsManager.inMemory(),
      noTools: "all",
    });

    const promptText = "先用 $log-analyzer 分析，再用 $report-gen 总结，最后核对 $log-analyzer";
    await session.prompt(promptText);

    expect(seenRequests.length).toBe(1);
    const deliveredUser = extractText(seenRequests[0]!.find((m) => m.role === "user"));
    expect(deliveredUser).toContain(`<skill name="log-analyzer" location="${join(skillsDir, "log-analyzer", "SKILL.md")}">`);
    expect(deliveredUser).toContain(`References are relative to ${join(skillsDir, "log-analyzer")}.`);
    expect(deliveredUser).toContain("Analyze logs carefully.");
    expect(deliveredUser).toContain(`<skill name="report-gen" location="${join(skillsDir, "report-gen", "SKILL.md")}">`);
    expect(deliveredUser).toContain(`References are relative to ${join(skillsDir, "report-gen")}.`);
    expect(deliveredUser).toContain("Write report cleanly.");
    // Deduplicated: log-analyzer appears only once as a skill block
    expect(deliveredUser.match(/<skill name="log-analyzer"/g)?.length).toBe(1);
    expect(deliveredUser.endsWith(promptText)).toBe(true);

    // Persisted user message stays clean raw text, and activation entry precedes it
    const branch = sessionManager.getBranch();
    const activationIdx = branch.findIndex((e) => e.type === "custom" && e.customType === "inline-skills/activation");
    const userIdx = branch.findIndex((e) => e.type === "message" && e.message.role === "user");
    expect(activationIdx).toBeGreaterThanOrEqual(0);
    expect(userIdx).toBeGreaterThan(activationIdx);
    const storedUser = branch[userIdx]!;
    if (storedUser.type === "message" && storedUser.message.role === "user") {
      expect(extractText(storedUser.message)).toBe(promptText);
    }

    // Fork and delete original SKILL.md on disk -> fresh process/session rebuilds index from JSONL
    // and still injects the self-contained snapshot on the next turn.
    const leafId = sessionManager.getLeafId()!;
    const forkedPath = sessionManager.createBranchedSession(leafId);
    expect(forkedPath).toBeDefined();
    unlinkSync(join(skillsDir, "report-gen", "SKILL.md"));

    const resumedLoader = new DefaultResourceLoader({
      cwd: root,
      agentDir: join(root, "agent"),
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noThemes: true,
      noContextFiles: true,
      noPromptTemplates: true,
      additionalSkillPaths: [skillsDir],
      extensionFactories: [registerFaux, inlineSkillsExtension],
    });
    await resumedLoader.reload();

    const resumedManager = SessionManager.open(forkedPath!, sessionDir);
    const { session: resumedSession } = await createAgentSession({
      cwd: root,
      agentDir: join(root, "agent"),
      model: faux.getModel(),
      thinkingLevel: "off",
      resourceLoader: resumedLoader,
      sessionManager: resumedManager,
      settingsManager: SettingsManager.inMemory(),
      noTools: "all",
    });
    await resumedSession.prompt("follow-up without new skills");
    const secondReq = seenRequests[1]!;
    const firstUserOnResume = extractText(secondReq.find((m) => m.role === "user"));
    expect(firstUserOnResume).toContain("Write report cleanly.");

    session.dispose();
    resumedSession.dispose();
  });

  test("handles mixed /skill: + queued steer/followUp and duplicate extension installs cleanly", async () => {
    const root = createTempDir("pi-inline-steer-");
    const skillsDir = join(root, "skills");
    writeSkill(skillsDir, "log-analyzer", "Log body.");
    writeSkill(skillsDir, "report-gen", "Report body.");

    const seenRequests: Message[][] = [];
    let releaseFirstTurn: (() => void) | undefined;
    const firstTurnStarted = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve;
    });
    let allowFinishFirstTurn: (() => void) | undefined;
    const waitFinishFirstTurn = new Promise<void>((resolve) => {
      allowFinishFirstTurn = resolve;
    });

    const faux = fauxProvider({
      api: "inline-steer-api",
      provider: "inline-steer",
      models: [{ id: "steer-model" }],
    });
    let callIndex = 0;
    faux.setResponses(
      Array.from({ length: 10 }, () => async (context) => {
        seenRequests.push(context.messages);
        const current = callIndex++;
        if (current === 0) {
          releaseFirstTurn?.();
          await waitFinishFirstTurn;
        }
        return fauxAssistantMessage(`reply-${current}`);
      }),
    );

    const registerFaux: ExtensionFactory = (pi) => {
      pi.registerProvider(faux.provider);
    };

    const resourceLoader = new DefaultResourceLoader({
      cwd: root,
      agentDir: join(root, "agent"),
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noThemes: true,
      noContextFiles: true,
      noPromptTemplates: true,
      additionalSkillPaths: [skillsDir],
      // Deliberately load TWO copies to verify owner election deduplication!
      extensionFactories: [registerFaux, inlineSkillsExtension, inlineSkillsExtension],
    });
    await resourceLoader.reload();

    const { session } = await createAgentSession({
      cwd: root,
      agentDir: join(root, "agent"),
      model: faux.getModel(),
      thinkingLevel: "off",
      resourceLoader,
      sessionManager: SessionManager.inMemory(root),
      settingsManager: SettingsManager.inMemory(),
      noTools: "all",
    });

    const firstPromise = session.prompt("start turn");
    await firstTurnStarted;

    // Queue a steer message mixing native /skill:log-analyzer with inline $report-gen and duplicate $log-analyzer
    await session.steer("/skill:log-analyzer 后续再用 $report-gen 和 $log-analyzer");
    allowFinishFirstTurn?.();
    await firstPromise;

    expect(seenRequests.length).toBeGreaterThanOrEqual(2);
    const steerUsers = seenRequests[1]!.filter((m) => m.role === "user").map(extractText);
    const steerDelivered = steerUsers.at(-1)!;
    expect(steerDelivered).toContain("Log body.");
    expect(steerDelivered).toContain("Report body.");
    // Must not duplicate either skill despite loading two extension instances and mentioning log-analyzer twice
    expect(steerDelivered.match(/<skill name="log-analyzer"/g)?.length).toBe(1);
    expect(steerDelivered.match(/<skill name="report-gen"/g)?.length).toBe(1);

    session.dispose();
  });
});

describe("composer zero-width mention painter", () => {
  const mockTheme = {
    name: "dark",
    getFgAnsi: (color: string) => (color === "mdCode" ? "\x1b[38;2;99;168;248m" : ""),
    getBgAnsi: (bg: string) => (bg === "selectedBg" ? "\x1b[48;2;38;56;80m" : ""),
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Theme;

  test("preserves visibleWidth, stripped text, and cursor APC markers while restoring Codex band bg", () => {
    const rawLine = "  先用 $log-\x1b_pi:c\x07\x1b_pi:fc\x07a\x1b_pi:/fc\x07nalyzer 分析  ";
    const style: ComposerStyle = { paint: "chip", cjkAutoTrigger: true, showBar: true };
    const seq = withEnv({ NO_COLOR: undefined }, () =>
      resolveMentionPaintSequences(mockTheme, style, {
        themeName: "codex-pi",
        mentionFg: "mdCode",
        chipBg: "selectedBg",
        restoreBg: () => "\x1b[48;2;51;51;54m",
        barPrefix: "◆",
        card: "codex",
      }),
    );
    expect(seq).toBeDefined();

    const painted = paintLineSpans(rawLine, [{ start: 5, end: 18, open: seq!.open, close: seq!.close }]);
    expect(visibleWidth(painted)).toBe(visibleWidth(rawLine));
    expect(stripTerminalSequences(painted)).toBe(stripTerminalSequences(rawLine));
    // Fake-cursor APC pair must stay atomic with zero SGR injected inside it
    expect(painted).toContain("\x1b_pi:c\x07\x1b_pi:fc\x07a\x1b_pi:/fc\x07");
    // Chip close restores Codex surface bg instead of emitting \x1b[0m
    expect(painted).toContain("\x1b[39m\x1b[48;2;51;51;54m");
    expect(painted).not.toContain("\x1b[0m");
  });

  test("emits zero SGR when NO_COLOR is set and skips rows whose visual slice mismatches", () => {
    const style: ComposerStyle = { paint: "fg", cjkAutoTrigger: true, showBar: true };
    const seqNoColor = withEnv({ NO_COLOR: "1" }, () => resolveMentionPaintSequences(mockTheme, style));
    expect(seqNoColor).toBeUndefined();

    const seqColor = withEnv({ NO_COLOR: undefined }, () => resolveMentionPaintSequences(mockTheme, style));
    const untouched = paintEditorFrameMentions({
      lines: ["top", "  mismatch text  ", "bottom"],
      bottomBorderIndex: 2,
      hiddenAbove: 0,
      paddingX: 2,
      logicalLines: ["$log-analyzer"],
      visualLines: [{ logicalLine: 0, startCol: 0, length: 13 }],
      mentions: [{ start: 0, end: 13, name: "log-analyzer", manualOnly: false }],
      paintSeq: seqColor,
    });
    expect(untouched[1]).toBe("  mismatch text  ");
  });

  test("suppresses orphan activation card after /fork rewrite and protects deleted skill in persisted markdown", () => {
    const handlers: Record<string, (...args: any[]) => any> = {};
    let entryRenderer: ((entry: any, options: any, theme: any) => any) | undefined;
    let mdTransformer: ((md: string, ctx: any) => string) | undefined;

    const fakePi = {
      on: (event: string, fn: (...args: any[]) => any) => {
        handlers[event] = fn;
        return () => {};
      },
      appendEntry: () => {},
      registerEntryRenderer: (_type: string, fn: any) => {
        entryRenderer = fn;
      },
      registerMarkdownTransformer: (fn: any) => {
        mdTransformer = fn;
      },
    } as any;

    const emptyCatalog = new SkillCatalog(() => []);
    const runtime = registerInlineSkillsRuntime(fakePi, emptyCatalog, {
      onSkillActivated: () => {},
      onUserMessageStarted: () => {},
    });
    registerInlineSkillsTranscript(fakePi, emptyCatalog, () => undefined, runtime);

    const activationData: ActivationEntryV1 = {
      v: 1,
      messageTimestamp: 12345,
      textHash: "deadbeef",
      skills: [
        {
          name: "log-analyzer",
          location: "/deleted/log-analyzer/SKILL.md",
          baseDir: "/deleted/log-analyzer",
          bytes: 42,
          manualOnly: false,
          status: "loaded",
          body: "body",
        },
      ],
    };

    // Orphan fork branch: activation entry followed by rewritten user prompt ("Never mind")
    runtime.setActiveContext({
      sessionManager: {
        getBranch: () => [
          { id: "act-1", type: "custom", customType: ACTIVATION_ENTRY_TYPE, data: activationData },
          { id: "msg-2", type: "message", message: { role: "user", content: "Never mind", timestamp: 99999 } },
        ],
      },
    } as any);
    expect(entryRenderer!({ id: "act-1", type: "custom", customType: ACTIVATION_ENTRY_TYPE, data: activationData }, { expanded: false, keyText: () => "ctrl+o" }, mockTheme)).toBeUndefined();

    // Matching persisted user message whose skill was later deleted from disk:
    // card renders AND markdown transformer still wraps $log-analyzer from persisted snapshot
    const promptText = "Use $log-analyzer and **bold**";
    const matchedData: ActivationEntryV1 = {
      ...activationData,
      textHash: (() => {
        let h = 0x811c9dc5;
        for (let i = 0; i < promptText.length; i++) {
          h ^= promptText.charCodeAt(i);
          h = Math.imul(h, 0x01000193);
        }
        return (h >>> 0).toString(16).padStart(8, "0");
      })(),
    };
    runtime.setActiveContext({
      sessionManager: {
        getBranch: () => [
          { id: "act-1", type: "custom", customType: ACTIVATION_ENTRY_TYPE, data: matchedData },
          { id: "msg-1", type: "message", message: { role: "user", content: promptText, timestamp: 12345 } },
        ],
      },
    } as any);
    expect(entryRenderer!({ id: "act-1", type: "custom", customType: ACTIVATION_ENTRY_TYPE, data: matchedData }, { expanded: false, keyText: () => "ctrl+o" }, mockTheme)).toBeDefined();
    expect(mdTransformer!(promptText, { messageId: "msg-1", messageType: "user", isStreaming: false, availableWidth: 80 })).toBe(
      "Use `$log-analyzer` and **bold**",
    );
  });

  test("StockInlineSkillsEditor preserves embedWorkingStatus and active bar clears on invalidate after empty draft", () => {
    const stubHandle: InlineSkillsHandle = {
      protocol: 1,
      version: "0.1.0",
      findMentions: () => [],
      isCjkTriggerContext: () => false,
      notifyAutocompleteEscape: () => {},
      getStyle: () => ({ paint: "fg", cjkAutoTrigger: true, showBar: true }),
      onStyleChange: () => () => {},
      registerSkin: () => () => {},
    };
    const editor = new StockInlineSkillsEditor(
      { requestRender: () => {}, terminal: { rows: 24 } } as any,
      { borderColor: (t: string) => t, selectList: {} as any },
      { matches: () => false } as any,
      () => mockTheme,
      stubHandle,
    );
    expect(editor.embedWorkingStatus).toBe(true);

    let draft = "$log-analyzer";
    const bar = createActiveSkillsBarComponent({
      ctx: { ui: { getEditorText: () => draft } } as any,
      theme: { name: "dark", fg: (_c: string, t: string) => t } as any,
      getStyle: () => ({ paint: "fg", cjkAutoTrigger: true, showBar: true }),
      findMentions: (text) => (text.includes("$log-analyzer") ? [{ start: 0, end: 13, name: "log-analyzer", manualOnly: false }] : []),
      getSkin: () => undefined,
    });
    expect(bar.render(80).length).toBe(1);
    draft = "";
    bar.invalidate();
    expect(bar.render(80)).toEqual([]);
  });

  test("preserves Pi 1.8.0 SessionManager.open default vs explicit sessionDir semantics", async () => {
    const root = createTempDir("pi-inline-180-");
    const workspace = join(root, "workspace");
    const customSessionDir = join(root, "custom-sessions");
    const skillsDir = join(root, "skills");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(customSessionDir, { recursive: true });
    writeSkill(skillsDir, "log-analyzer", "Analyze logs thoroughly.");

    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage("Turn 1 complete.")]);
    const registerFaux: ExtensionFactory = (pi) => {
      pi.registerProvider(faux.provider);
    };

    const loader = new DefaultResourceLoader({
      cwd: workspace,
      agentDir: join(root, "agent"),
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noThemes: true,
      noContextFiles: true,
      noPromptTemplates: true,
      additionalSkillPaths: [skillsDir],
      extensionFactories: [registerFaux, inlineSkillsExtension],
    });
    await loader.reload();

    const sessionManager = SessionManager.create(workspace, customSessionDir);
    const { session } = await createAgentSession({
      cwd: workspace,
      agentDir: join(root, "agent"),
      model: faux.getModel(),
      thinkingLevel: "off",
      resourceLoader: loader,
      sessionManager,
      settingsManager: SettingsManager.inMemory(),
      noTools: "all",
    });

    await session.prompt("Check $log-analyzer now");
    const sessionFile = sessionManager.getSessionFile()!;

    const openedExplicit = SessionManager.open(sessionFile, customSessionDir);
    expect(openedExplicit.getCustomSessionDir()).toBe(customSessionDir);
    expect(openedExplicit.usesDefaultSessionDir()).toBe(false);
    expect(openedExplicit.getSessionDir()).toBe(customSessionDir);

    const openedDefault = SessionManager.open(sessionFile);
    expect(openedDefault.getCustomSessionDir()).toBeUndefined();
    expect(openedDefault.usesDefaultSessionDir()).toBe(true);
    expect(openedDefault.getSessionDir()).not.toBe(customSessionDir);

    session.dispose();
  });

  test("paintLineSpans applies 1:1 replaceText outside fake-cursor markers while revealing literal text under cursor", () => {
    const spans = [
      { start: 0, end: 1, open: "\x1b[39m", close: "\x1b[39m", replaceText: " " },
      { start: 1, end: 5, open: "\x1b[3m", close: "\x1b[23m" },
    ];
    const atRest = paintLineSpans("$test ok", spans);
    expect(stripTerminalSequences(atRest)).toBe(" test ok");
    expect(visibleWidth(atRest)).toBe(visibleWidth("$test ok"));

    const cursorOnSigil = "\x1b_pi:fc\x07$\x1b_pi:/fc\x07test ok";
    const painted = paintLineSpans(cursorOnSigil, spans);
    expect(painted.startsWith("\x1b_pi:fc\x07$\x1b_pi:/fc\x07")).toBe(true);
    expect(painted).toContain("\x1b[3mtest\x1b[23m");
  });

  test("formatUserMarkdown applies skin.formatUserMention idempotently across theme-first and inline-first passes", () => {
    const transformers: Array<(md: string, ctx: { messageId?: string }) => string> = [];
    const stubPi = {
      registerEntryRenderer: () => {},
      registerMarkdownTransformer: (fn: (md: string, ctx: { messageId?: string }) => string) => {
        transformers.push(fn);
      },
    } as any;
    const catalog = new SkillCatalog(() => [
      { name: "skill:verify-aside", description: "Verify", source: "skill", sourceInfo: { path: "/tmp/verify-aside/SKILL.md", scope: "project" } } as any,
    ]);
    const skin = {
      themeName: "antigravity-pi",
      mentionFg: "mdCode" as const,
      chipBg: "selectedBg" as const,
      barPrefix: "▸",
      card: "codex" as const,
      formatUserMention: ({ name }: { rawText: string; name: string; manualOnly: boolean }) =>
        `\`\x1b[3m${name}\x1b[23m\``,
    };
    const formatUserMarkdown = registerInlineSkillsTranscript(
      stubPi,
      catalog,
      (name) => (name === "antigravity-pi" ? skin : undefined),
      {
        hasMatchingUserMessage: () => true,
        getPersistedCatalogForMessageId: () => catalog.snapshot(),
      } as any,
      () => "antigravity-pi",
    );

    expect(transformers.length).toBe(1);
    const firstPass = formatUserMarkdown("Run $verify-aside and keep $unknown literal.");
    expect(firstPass).toBe("Run `\x1b[3mverify-aside\x1b[23m` and keep $unknown literal.");
    // Running the registered transformer second (theme-first order) is a strict no-op.
    expect(transformers[0]!(firstPass, {})).toBe(firstPass);
  });

  test("readEditorVisualLines reads validated Pi 1.11 cached layout across multiline, CJK, combining marks, resize, and malformed fallback", () => {
    const editor = new Editor(
      { requestRender: () => {}, terminal: { rows: 12, columns: 40 } } as any,
      {
        borderColor: (t: string) => t,
        selectList: {
          selectedPrefix: (t: string) => t,
          selectedText: (t: string) => t,
          description: (t: string) => t,
          scrollInfo: (t: string) => t,
          noMatch: (t: string) => t,
        },
      },
      { paddingX: 1 },
    );
    const logical = ["", "先用 $tiny-audit 检查 e\u0301 和 long-wrapping-token", "second $report-gen line"];
    editor.setText(logical.join("\n"));

    for (const width of [20, 40, 24]) {
      editor.render(width);
      const rawBefore = (editor as any).getVisualLayout((editor as any).lastWidth);
      const slices = readEditorVisualLines(editor, logical);
      expect(slices).toBeDefined();
      expect(slices!.length).toBe(rawBefore.rows.length);
      expect((editor as any).getVisualLayout((editor as any).lastWidth)).toBe(rawBefore);
      // Mutating returned array does not touch host cache.
      (slices as any[]).push({ logicalLine: 99, startCol: 0, length: 1 });
      expect(rawBefore.rows.length).toBe(slices!.length - 1);
      for (let i = 0; i < rawBefore.rows.length; i++) {
        const s = slices![i]!;
        expect(logical[s.logicalLine]!.slice(s.startCol, s.startCol + s.length)).toBe(rawBefore.rows[i].text);
      }
    }

    // StockInlineSkillsEditor paints mentions on real Pi 1.11 Editor at 40 cols without touching APC cursor markers.
    const handle: InlineSkillsHandle = {
      protocol: 1,
      version: "0.1.0",
      findMentions: (text) => {
        const idx = text.indexOf("$tiny-audit");
        return idx >= 0 ? [{ start: idx, end: idx + "$tiny-audit".length, name: "tiny-audit", manualOnly: false }] : [];
      },
      isCjkTriggerContext: () => false,
      notifyAutocompleteEscape: () => {},
      getStyle: () => ({ paint: "fg", cjkAutoTrigger: true, showBar: true }),
      onStyleChange: () => () => {},
      registerSkin: () => () => {},
    };
    const stock = new StockInlineSkillsEditor(
      { requestRender: () => {}, terminal: { rows: 12, columns: 40 } } as any,
      { borderColor: (t: string) => t, selectList: {} as any },
      { matches: () => false } as any,
      () => mockTheme,
      handle,
    );
    stock.setText("先用 $tiny-audit 检查宽行折行效果");
    const rendered = withEnv({ NO_COLOR: undefined }, () => stock.render(20));
    expect(rendered.some((line) => line.includes("\x1b[38;2;99;168;248m"))).toBe(true);

    // Malformed host layout falls back safely to undefined.
    expect(readEditorVisualLines({ lastWidth: 20, getVisualLayout: () => ({ rows: [{ logicalLine: 5, startCol: 0, length: 1 }] }) }, ["ok"])).toBeUndefined();
    expect(readEditorVisualLines({ lastWidth: 20, getVisualLayout: () => ({ rows: [{ logicalLine: 0, startCol: 0, length: 2, text: "zz" }] }) }, ["ok"])).toBeUndefined();
    expect(readEditorVisualLines({ lastWidth: 20, getVisualLayout: () => { throw new Error("boom"); } }, ["ok"])).toBeUndefined();
  });

  test("selecting a $tiny-audit file via @ autocomplete inserts ./$tiny-audit with zero skill activation while manual $tiny-audit activates once", async () => {
    const root = createTempDir("pi-inline-b2-");
    const skillsDir = join(root, "skills");
    mkdirSync(join(root, "$tiny-audit"), { recursive: true });
    writeFileSync(join(root, "$tiny-audit-file"), "file-body\n", "utf8");
    writeFileSync(join(root, "$tiny-audit", "global.d.ts"), "export {};\n", "utf8");
    const sentinel = "SENTINEL-TINY-AUDIT-BODY-1110";
    writeSkill(skillsDir, "tiny-audit-file", sentinel);

    const catalog = new SkillCatalog(() => [
      {
        name: "skill:tiny-audit-file",
        description: "Colliding skill",
        source: "skill",
        sourceInfo: { path: join(skillsDir, "tiny-audit-file", "SKILL.md"), scope: "project" },
      } as any,
    ]);
    const ctrl = createAutocompleteController(catalog);
    const combined = new CombinedAutocompleteProvider([], root);
    const nativeAtProvider = {
      triggerCharacters: ["@"],
      async getSuggestions(lines: string[], cursorLine: number, cursorCol: number, opts: { signal: AbortSignal; force?: boolean }) {
        const line = lines[cursorLine] ?? "";
        const prefix = line.slice(0, cursorCol);
        if (prefix === "@tiny-audit-f") {
          return {
            prefix,
            items: [{ value: "@$tiny-audit-file", label: "$tiny-audit-file", trigger: "@" }],
          };
        }
        return combined.getSuggestions(lines, cursorLine, cursorCol, opts);
      },
      applyCompletion: combined.applyCompletion.bind(combined),
    };
    const wrapped = ctrl.wrap(nativeAtProvider);

    const editor = new Editor(
      { requestRender: () => {}, terminal: { rows: 12, columns: 60 } } as any,
      {
        borderColor: (t: string) => t,
        selectList: {
          selectedPrefix: (t: string) => t,
          selectedText: (t: string) => t,
          description: (t: string) => t,
          scrollInfo: (t: string) => t,
          noMatch: (t: string) => t,
        },
      },
      { paddingX: 1 },
    );
    editor.setAutocompleteProvider(wrapped);
    editor.setText("@tiny-audit-f");
    editor.handleInput("\t");
    // Wait for async getSuggestions + selection menu to populate, then accept with Tab.
    await new Promise((r) => setTimeout(r, 20));
    if (editor.isShowingAutocomplete()) {
      editor.handleInput("\t");
    }
    const editorInserted = editor.getText().trim();
    expect(editorInserted).toBe("./$tiny-audit-file");

    const seenRequests: Message[][] = [];
    const faux = fauxProvider({
      api: "inline-b2-api",
      provider: "inline-b2",
      models: [{ id: "b2-model" }],
    });
    faux.setResponses([
      async (ctx) => { seenRequests.push(ctx.messages); return fauxAssistantMessage("OK-1"); },
      async (ctx) => { seenRequests.push(ctx.messages); return fauxAssistantMessage("OK-2"); },
    ]);
    const registerFaux: ExtensionFactory = (pi) => { pi.registerProvider(faux.provider); };
    const loader = new DefaultResourceLoader({
      cwd: root,
      agentDir: join(root, "agent"),
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noThemes: true,
      noContextFiles: true,
      noPromptTemplates: true,
      additionalSkillPaths: [skillsDir],
      extensionFactories: [registerFaux, inlineSkillsExtension],
    });
    await loader.reload();

    const sessionManager = SessionManager.inMemory(root);
    const { session } = await createAgentSession({
      cwd: root,
      agentDir: join(root, "agent"),
      model: faux.getModel(),
      thinkingLevel: "off",
      resourceLoader: loader,
      sessionManager,
      settingsManager: SettingsManager.inMemory(),
      noTools: "all",
    });

    await session.prompt(editorInserted);
    const firstUser = extractText(seenRequests[0]!.find((m) => m.role === "user"));
    expect(firstUser).toBe("./$tiny-audit-file");
    expect(firstUser.includes(sentinel)).toBe(false);
    expect(sessionManager.getBranch().filter((e) => e.type === "custom" && e.customType === ACTIVATION_ENTRY_TYPE)).toHaveLength(0);

    await session.prompt("Run $tiny-audit-file and $tiny-audit-file");
    const secondUser = extractText(seenRequests[1]!.filter((m) => m.role === "user").at(-1));
    expect(secondUser.split(sentinel).length - 1).toBe(1);
    expect(sessionManager.getBranch().filter((e) => e.type === "custom" && e.customType === ACTIVATION_ENTRY_TYPE)).toHaveLength(1);

    session.dispose();
  });

  test("real Editor blocks stale cross-token Ctrl+E + Tab acceptance in both skill-to-file and file-to-skill directions", async () => {
    const catalog = new SkillCatalog(() => [
      {
        name: "skill:report-gen",
        description: "Report generator",
        source: "skill",
        sourceInfo: { path: "/skills/report-gen/SKILL.md", scope: "user" },
      } as any,
      {
        name: "skill:report-summary",
        description: "Report summary",
        source: "skill",
        sourceInfo: { path: "/skills/report-summary/SKILL.md", scope: "user" },
      } as any,
    ]);
    const ctrl = createAutocompleteController(catalog);
    const nativeProvider = {
      triggerCharacters: ["@"],
      async getSuggestions(lines: string[], cursorLine: number, cursorCol: number) {
        const prefix = (lines[cursorLine] ?? "").slice(0, cursorCol);
        if (prefix.startsWith("@READ")) {
          return {
            prefix,
            items: [
              { value: "@README.md", label: "README.md", trigger: "@" },
              { value: "@README.en.md", label: "README.en.md", trigger: "@" },
            ],
          };
        }
        return null;
      },
      applyCompletion(lines: string[], cursorLine: number, cursorCol: number, item: { value: string }, prefix: string) {
        const line = lines[cursorLine] ?? "";
        const before = line.slice(0, cursorCol - prefix.length);
        const after = line.slice(cursorCol);
        const next = [...lines];
        next[cursorLine] = `${before}${item.value}${after}`;
        return { lines: next, cursorLine, cursorCol: before.length + item.value.length };
      },
    };
    const wrapped = ctrl.wrap(nativeProvider);

    const makeEditor = () => {
      const ed = new Editor(
        { requestRender: () => {}, terminal: { rows: 12, columns: 60 } } as any,
        {
          borderColor: (t: string) => t,
          selectList: {
            selectedPrefix: (t: string) => t,
            selectedText: (t: string) => t,
            description: (t: string) => t,
            scrollInfo: (t: string) => t,
            noMatch: (t: string) => t,
          },
        },
        { paddingX: 1 },
      );
      ed.setAutocompleteProvider(wrapped);
      return ed;
    };

    // Direction 1: skill menu open on `$rep`, then cursor jumps to end of `$rep @README` via Ctrl+E and hits Tab.
    const ed1 = makeEditor();
    ed1.setText("$rep @README");
    for (let i = 0; i < " @README".length; i++) ed1.handleInput("\x1b[D");
    ed1.handleInput("\t");
    await new Promise((r) => setTimeout(r, 20));
    expect(ed1.isShowingAutocomplete()).toBe(true);
    ed1.handleInput("\x05"); // Ctrl+E to end of line
    ed1.handleInput("\t");
    expect(ed1.getText()).toBe("$rep @README");

    // Direction 2a: file menu open on `@README`, then Ctrl+U + `$rep` + Tab leaves `$rep` completely intact.
    const ed2 = makeEditor();
    ed2.setText("@README");
    ed2.handleInput("\t");
    await new Promise((r) => setTimeout(r, 20));
    expect(ed2.isShowingAutocomplete()).toBe(true);
    for (const key of ["\x15", "$", "r", "e", "p", "\t"]) ed2.handleInput(key);
    expect(ed2.getText()).toBe("$rep");

    // Direction 2b: file menu open on `@README`, then Ctrl+E past `$rep` + Tab never replaces `$rep` with `README.md`.
    const ed3 = makeEditor();
    ed3.setText("@README $rep");
    for (let i = 0; i < " $rep".length; i++) ed3.handleInput("\x1b[D");
    ed3.handleInput("\t");
    await new Promise((r) => setTimeout(r, 20));
    expect(ed3.isShowingAutocomplete()).toBe(true);
    ed3.handleInput("\x05"); // Ctrl+E to end of line
    ed3.handleInput("\t");
    expect(ed3.getText()).toContain("$rep");
    expect(ed3.getText()).not.toContain("README.md");
  });
});
