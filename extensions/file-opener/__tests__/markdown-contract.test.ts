import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Container, getOsc8LinkAtColumn, setCapabilityOverrides, stripTerminalSequences, type MarkdownTheme } from "@earendil-works/pi-tui";
import { AssistantMessageComponent, VERSION } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatCodexMarkdown } from "../../codex-ui/src/markdown.js";
import { formatMarkdown as formatClaudeMarkdown } from "../../claude-code-ui/src/markdown.js";
import { formatAntigravityMarkdown } from "../../antigravity-ui/src/markdown.js";
import { withEnv } from "../../../test-support/env.js";
import { mountTranscript } from "../src/pi-markdown.js";
import { FileOpenerRuntime } from "../src/runtime.js";

const OSC8_RE = /\x1b\]8;[^;]*;[^\x07\x1b]*(?:\x07|\x1b\\)/g;

function stripOnlyOsc8(line: string): string {
  return line.replace(OSC8_RE, "");
}

function createStyledMarkdownTheme(cwd: string): MarkdownTheme {
  return {
    heading: (s) => `\x1b[1m${s}\x1b[22m`,
    link: (s) => `\x1b[34m${s}\x1b[39m`,
    linkUrl: (s) => `\x1b[2m${s}\x1b[22m`,
    code: (s) => `\x1b[36m${s}\x1b[39m`,
    codeBlock: (s) => s,
    codeBlockBorder: (s) => s,
    quote: (s) => `\x1b[3m${s}\x1b[23m`,
    quoteBorder: (s) => s,
    hr: (s) => s,
    listBullet: (s) => s,
    bold: (s) => `\x1b[1m${s}\x1b[22m`,
    italic: (s) => `\x1b[3m${s}\x1b[23m`,
    strikethrough: (s) => s,
    underline: (s) => `\x1b[4m${s}\x1b[24m`,
    resolveLink: (href) => {
      if (/^(https?|mailto|file):/i.test(href)) return href;
      const clean = href.replace(/(:\d+(:\d+)?|#L\d+(-L?\d+)?)$/, "");
      return pathToFileURL(join(cwd, clean)).href;
    },
  };
}

function makeFakeTui(mode: "regular" | "fullscreen" = "regular") {
  const headerContainer = new Container();
  const loadedContainer = new Container();
  const chatContainer = new Container();
  const documentContainer = new Container();
  documentContainer.addChild(headerContainer);
  documentContainer.addChild(loadedContainer);
  documentContainer.addChild(chatContainer);

  let renderRequests = 0;
  const tui = {
    mode,
    children: [documentContainer],
    openUrl: () => {},
    requestRender: () => {
      renderRequests++;
    },
  };
  return { tui, chatContainer, getRenderRequests: () => renderRequests };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for async condition`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function assistantMsg(text: string) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "test" as const,
    provider: "test" as const,
    model: "test" as const,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop" as const,
    timestamp: Date.now(),
  };
}

it("only mounts transcript hooks on the pinned Pi release and restores them on disposal", () => {
  const { tui, chatContainer } = makeFakeTui();
  const runtime = new FileOpenerRuntime();
  const original = chatContainer.addChild;
  for (const version of ["1.11.0", "1.12.1", `${VERSION}-rc.1`]) {
    expect(mountTranscript(tui as never, runtime, version)).toEqual({
      ok: false,
      reason: "unsupported",
      detail: `Unsupported Pi host version ${version}; expected ${VERSION}`,
    });
    expect(chatContainer.addChild).toBe(original);
  }

  const mounted = mountTranscript(tui as never, runtime);
  expect(mounted.ok).toBe(true);
  if (mounted.ok) {
    expect(chatContainer.addChild).not.toBe(original);
    mounted.value();
    expect(chatContainer.addChild).toBe(original);
  }
});

it("leaves the fullscreen URL handler intact when the transcript layout is unsupported", () => {
  const { tui } = makeFakeTui("fullscreen");
  tui.children[0]!.clear();
  const original = tui.openUrl;
  const runtime = new FileOpenerRuntime();
  runtime.startSession({
    mode: "tui",
    ui: { setWidget: (_key: string, factory: (t: unknown) => void) => factory(tui) },
  } as never);
  try {
    expect(tui.openUrl).toBe(original);
    expect(runtime.configStatusSummary()).toContain("mode=fullscreen");
  } finally {
    runtime.shutdown();
  }
});

describe("file-opener Markdown and theme contracts", () => {
  let root: string;
  let cwd: string;
  let cfgPath: string;

  beforeEach(() => {
    setCapabilityOverrides({ hyperlinks: true });
    root = mkdtempSync(join(tmpdir(), "pi-file-opener-md-"));
    cwd = join(root, "repo");
    cfgPath = join(root, "file-opener.json");
    mkdirSync(join(cwd, "src", "www.example.com"), { recursive: true });
    writeFileSync(join(cwd, "src", "main.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(join(cwd, "src", "www.example.com", "main.ts"), "export const b = 2;\n", "utf8");
    writeFileSync(join(cwd, "README.md"), "# Demo\n", "utf8");
    const cmd = join(cwd, "evil.command");
    writeFileSync(cmd, "#!/bin/sh\necho bad\n", "utf8");
    chmodSync(cmd, 0o755);
    writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 1,
        associations: { ".ts": "cursor" },
      }),
      "utf8",
    );
  });

  afterEach(() => {
    setCapabilityOverrides({});
    rmSync(root, { recursive: true, force: true });
  });

  it("preserves exact SGR styling across stock, Codex, Claude, and Antigravity themes", async () => {
    const sample = [
      "Inspect src/main.ts:42 and `src/www.example.com/main.ts:10:2` and README.md.",
      "",
      "- `src/main.ts:42-56`",
      "",
      "| File | Link |",
      "| --- | --- |",
      "| `README.md` | [open](src/main.ts:42) |",
    ].join("\n");

    const transformers = [
      { name: "stock", list: [] },
      { name: "codex", list: [formatCodexMarkdown] },
      { name: "claude", list: [formatClaudeMarkdown] },
      { name: "antigravity", list: [formatAntigravityMarkdown] },
    ];

    for (const variant of transformers) {
      const baseline = new AssistantMessageComponent(
        assistantMsg(sample),
        false,
        createStyledMarkdownTheme(cwd),
        "",
        1,
        variant.list,
      );
      const baseLines = baseline.render(90).map(stripOnlyOsc8);

      const { tui, chatContainer, getRenderRequests } = makeFakeTui("regular");
      const decorated = new AssistantMessageComponent(
        assistantMsg(sample),
        false,
        createStyledMarkdownTheme(cwd),
        "",
        1,
        variant.list,
      );
      chatContainer.addChild(decorated);

      const runtime = new FileOpenerRuntime({ getConfigPath: () => cfgPath });
      runtime.startSession({
        mode: "tui",
        hasUI: true,
        cwd,
        sessionManager: { getCwd: () => cwd, buildContextEntries: () => [] },
        ui: {
          notify: () => {},
          setWidget: (_key: string, factory: (t: unknown) => { dispose(): void }) => {
            factory(tui);
          },
        },
      } as never);
      await waitUntil(() => getRenderRequests() >= 1);

      const decRawLines = decorated.render(90);
      const decWithoutOsc8 = decRawLines.map(stripOnlyOsc8);

      // Stripping ONLY OSC 8 yields byte-identical SGR, prefixes, padding, and lines.
      expect(decWithoutOsc8, variant.name).toEqual(baseLines);

      const firstLine = decRawLines.find((l) => stripTerminalSequences(l).includes("Inspect"))!;
      const plainIdx = stripTerminalSequences(firstLine).indexOf("src/main.ts:42");
      const codeIdx = stripTerminalSequences(firstLine).indexOf("src/www.example.com/main.ts:10:2");
      const bareIdx = stripTerminalSequences(firstLine).indexOf("README.md");

      expect(getOsc8LinkAtColumn(firstLine, plainIdx + 2)).toContain("cursor://file/");
      expect(getOsc8LinkAtColumn(firstLine, plainIdx + 2)).toMatch(/:42$/);
      expect(getOsc8LinkAtColumn(firstLine, codeIdx + 5)).toContain("cursor://file/");
      expect(getOsc8LinkAtColumn(firstLine, codeIdx + 5)).toMatch(/www\.example\.com\/main\.ts:10:2$/);
      expect(getOsc8LinkAtColumn(firstLine, bareIdx + 2)).toMatch(/^file:\/\/\/.*README\.md$/);

      runtime.shutdown();
    }
  });

  it("blocks streaming leaks, unsafe links, directories, missing file:// links, and NO_COLOR OSC 8", async () => {
    const sample = "[A](src/main.ts:42) [B](src/main.ts:99) [DIR](src) [EXEC](evil.command) [RAW](file:///does-not-exist-xyz.md) [WEB](https://pi.dev)";
    const { tui, chatContainer, getRenderRequests } = makeFakeTui("fullscreen");

    const comp = new AssistantMessageComponent(
      undefined,
      false,
      createStyledMarkdownTheme(cwd),
      "",
      1,
      [],
    );
    chatContainer.addChild(comp);

    const runtime = new FileOpenerRuntime({ getConfigPath: () => cfgPath });
    runtime.startSession({
      mode: "tui",
      hasUI: true,
      cwd,
      sessionManager: { getCwd: () => cwd, buildContextEntries: () => [] },
      ui: {
        notify: () => {},
        setWidget: (_key: string, factory: (t: unknown) => { dispose(): void }) => {
          factory(tui);
        },
      },
    } as never);
    await waitUntil(() => runtime.configStatusSummary().includes("(loaded)"));

    // Streaming frame: local links must NOT leak raw host file:// URLs, while external https:// stays intact.
    comp.updateContent(assistantMsg(sample), true);
    const streamLine = comp.render(140).find((l) => stripTerminalSequences(l).includes("WEB"))!;
    const streamVis = stripTerminalSequences(streamLine);
    expect(getOsc8LinkAtColumn(streamLine, streamVis.indexOf("A"))).toBeUndefined();
    expect(getOsc8LinkAtColumn(streamLine, streamVis.indexOf("DIR"))).toBeUndefined();
    expect(getOsc8LinkAtColumn(streamLine, streamVis.indexOf("EXEC"))).toBeUndefined();
    expect(getOsc8LinkAtColumn(streamLine, streamVis.indexOf("RAW"))).toBeUndefined();
    expect(getOsc8LinkAtColumn(streamLine, streamVis.indexOf("WEB"))).toBe("https://pi.dev");

    // Stream finishes with identical text: A and B get distinct opaque fullscreen URLs; DIR/EXEC/RAW stay unlinked.
    const rendersBeforeFinal = getRenderRequests();
    comp.updateContent(assistantMsg(sample), false);
    await waitUntil(() => getRenderRequests() > rendersBeforeFinal);

    const finalLine = comp.render(140).find((l) => stripTerminalSequences(l).includes("WEB"))!;
    const finalVis = stripTerminalSequences(finalLine);
    const urlA = getOsc8LinkAtColumn(finalLine, finalVis.indexOf("A"));
    const urlB = getOsc8LinkAtColumn(finalLine, finalVis.indexOf("B"));
    expect(urlA).toMatch(/^pi-file-opener:\/\//);
    expect(urlB).toMatch(/^pi-file-opener:\/\//);
    expect(urlA).not.toBe(urlB);
    expect(getOsc8LinkAtColumn(finalLine, finalVis.indexOf("DIR"))).toBeUndefined();
    expect(getOsc8LinkAtColumn(finalLine, finalVis.indexOf("EXEC"))).toBeUndefined();
    expect(getOsc8LinkAtColumn(finalLine, finalVis.indexOf("RAW"))).toBeUndefined();
    expect(getOsc8LinkAtColumn(finalLine, finalVis.indexOf("WEB"))).toBe("https://pi.dev");

    // NO_COLOR=1 disables plugin OSC 8 cleanly without breaking render.
    withEnv({ NO_COLOR: "1" }, () => {
      comp.invalidate();
      const noColorLine = comp.render(140).find((l) => stripTerminalSequences(l).includes("WEB"))!;
      const noColorVis = stripTerminalSequences(noColorLine);
      expect(getOsc8LinkAtColumn(noColorLine, noColorVis.indexOf("A"))).toBeUndefined();
    });

    runtime.shutdown();
  });

  it("sanitizes raw control chars on display without mutating original assistant message content", async () => {
    const rawText = "Smuggled \x1b]8;;https://evil.test\x07src/main.ts:42\x1b]8;;\x07 text";
    const msg = assistantMsg(rawText);
    const { tui, chatContainer } = makeFakeTui("regular");
    const comp = new AssistantMessageComponent(msg, false, createStyledMarkdownTheme(cwd), "", 1, []);
    chatContainer.addChild(comp);

    const runtime = new FileOpenerRuntime({ getConfigPath: () => cfgPath });
    runtime.startSession({
      mode: "tui",
      hasUI: true,
      cwd,
      sessionManager: { getCwd: () => cwd, buildContextEntries: () => [] },
      ui: {
        notify: () => {},
        setWidget: (_key: string, factory: (t: unknown) => { dispose(): void }) => {
          factory(tui);
        },
      },
    } as never);
    await waitUntil(() => runtime.configStatusSummary().includes("(loaded)"));

    const lines = comp.render(120);
    const joined = lines.join("\n");
    expect(joined).not.toContain("https://evil.test\x07");
    expect(msg.content[0]!.text).toBe(rawText);

    runtime.shutdown();
  });

  it("defers CLI-only regular-mode notification outside render so chatContainer is never mutated mid-frame", async () => {
    const cliCfgPath = join(root, "cli-only.json");
    writeFileSync(cliCfgPath, JSON.stringify({ version: 1, associations: { ".ts": "sublime" } }), "utf8");
    const { tui, chatContainer, getRenderRequests } = makeFakeTui("regular");
    const comp = new AssistantMessageComponent(
      assistantMsg("Open src/main.ts:12:4"),
      false,
      createStyledMarkdownTheme(cwd),
      "",
      1,
      [],
    );
    chatContainer.addChild(comp);

    let inRender = false;
    let notifiedDuringRender = false;
    const notifications: string[] = [];

    const runtime = new FileOpenerRuntime({ getConfigPath: () => cliCfgPath });
    runtime.startSession({
      mode: "tui",
      hasUI: true,
      cwd,
      sessionManager: { getCwd: () => cwd, buildContextEntries: () => [] },
      ui: {
        notify: (message: string) => {
          if (inRender) notifiedDuringRender = true;
          notifications.push(message);
        },
        setWidget: (_key: string, factory: (t: unknown) => { dispose(): void }) => {
          factory(tui);
        },
      },
    } as never);
    await waitUntil(() => getRenderRequests() >= 1);

    inRender = true;
    comp.render(100);
    inRender = false;

    expect(notifiedDuringRender).toBe(false);
    expect(notifications.length).toBe(0);

    await waitUntil(() => notifications.length >= 1);
    expect(notifications.length).toBe(1);
    expect(notifications[0]).toContain("CLI-only");

    runtime.shutdown();
  });

  it("clears positive cache and revokes mounted links when bash turns a viewable file executable", async () => {
    const emptyCfgPath = join(root, "zero.json");
    const targetFile = join(cwd, "README.md");
    const { tui, chatContainer, getRenderRequests } = makeFakeTui("regular");
    const comp = new AssistantMessageComponent(
      assistantMsg("Read README.md now."),
      false,
      createStyledMarkdownTheme(cwd),
      "",
      1,
      [],
    );
    chatContainer.addChild(comp);

    const runtime = new FileOpenerRuntime({ getConfigPath: () => emptyCfgPath });
    runtime.startSession({
      mode: "tui",
      hasUI: true,
      cwd,
      sessionManager: { getCwd: () => cwd, buildContextEntries: () => [] },
      ui: {
        notify: () => {},
        setWidget: (_key: string, factory: (t: unknown) => { dispose(): void }) => {
          factory(tui);
        },
      },
    } as never);
    await waitUntil(() => getRenderRequests() >= 1);

    const beforeLine = comp.render(80).find((l) => stripTerminalSequences(l).includes("README.md"))!;
    const idx = stripTerminalSequences(beforeLine).indexOf("README.md");
    expect(getOsc8LinkAtColumn(beforeLine, idx + 1)).toMatch(/^file:\/\/\/.*README\.md$/);

    // Simulate a bash command marking README.md executable (+x) within the 5s positive cache window.
    chmodSync(targetFile, 0o755);
    const rendersBeforeBash = getRenderRequests();
    runtime.onToolExecutionEnd("bash", { command: "chmod +x README.md" });
    await waitUntil(() => getRenderRequests() > rendersBeforeBash);

    const afterLine = comp.render(80).find((l) => stripTerminalSequences(l).includes("README.md"))!;
    expect(getOsc8LinkAtColumn(afterLine, idx + 1)).toBeUndefined();

    // New reply right after bash must also not reuse stale positive cache.
    const comp2 = new AssistantMessageComponent(
      assistantMsg("Still README.md."),
      false,
      createStyledMarkdownTheme(cwd),
      "",
      1,
      [],
    );
    const rendersBeforeNew = getRenderRequests();
    chatContainer.addChild(comp2);
    await waitUntil(() => getRenderRequests() > rendersBeforeNew);
    const line2 = comp2.render(80).find((l) => stripTerminalSequences(l).includes("README.md"))!;
    const idx2 = stripTerminalSequences(line2).indexOf("README.md");
    expect(getOsc8LinkAtColumn(line2, idx2 + 1)).toBeUndefined();

    runtime.shutdown();
  });
});
