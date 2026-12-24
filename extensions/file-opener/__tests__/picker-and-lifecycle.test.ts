import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileOpenerExtension } from "../src/index.js";
import type { Invocation } from "../src/model.js";

class FakeEventBus {
  private listeners = new Map<string, Array<(payload: unknown) => void>>();
  on(event: string, fn: (payload: unknown) => void): () => void {
    let list = this.listeners.get(event);
    if (!list) {
      list = [];
      this.listeners.set(event, list);
    }
    list.push(fn);
    return () => {
      const idx = list!.indexOf(fn);
      if (idx !== -1) list!.splice(idx, 1);
    };
  }
  emit(event: string, payload: unknown): void {
    for (const fn of this.listeners.get(event) ?? []) {
      fn(payload);
    }
  }
}

function createFakePi(events: FakeEventBus) {
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => Promise<void> | void }>();
  return {
    events,
    commands,
    on(event: string, fn: (...args: unknown[]) => unknown) {
      let list = handlers.get(event);
      if (!list) {
        list = [];
        handlers.set(event, list);
      }
      list.push(fn);
      return () => {};
    },
    registerCommand(name: string, opts: { description?: string; handler: (args: string, ctx: unknown) => Promise<void> | void }) {
      commands.set(name, opts);
    },
    emit(event: string, ...args: unknown[]) {
      for (const fn of handlers.get(event) ?? []) {
        fn(...args);
      }
    },
  };
}

describe("file-opener picker, reload, and lifecycle", () => {
  let root: string;
  let cwd: string;
  let cfgPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-file-opener-picker-"));
    cwd = join(root, "repo");
    cfgPath = join(root, "file-opener.json");
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(join(cwd, "src", "main.ts"), "export const x = 1;\n", "utf8");
    writeFileSync(join(cwd, "README.md"), "# Readme\n", "utf8");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("elects a single owner across duplicate installs and warns once on the second instance", () => {
    const bus = new FakeEventBus();
    const pi1 = createFakePi(bus);
    const pi2 = createFakePi(bus);

    createFileOpenerExtension({ getConfigPath: () => cfgPath })(pi1 as never);
    createFileOpenerExtension({ getConfigPath: () => cfgPath })(pi2 as never);

    expect(pi1.commands.has("open")).toBe(true);
    expect(pi2.commands.has("open")).toBe(false);

    const notices: Array<{ msg: string; level: string }> = [];
    const ctx = {
      mode: "tui",
      hasUI: true,
      cwd,
      sessionManager: { getCwd: () => cwd, buildContextEntries: () => [] },
      ui: {
        notify: (msg: string, level = "info") => notices.push({ msg, level }),
        setWidget: () => {},
      },
    };
    pi2.emit("session_start", { reason: "startup" }, ctx);
    pi2.emit("session_start", { reason: "new" }, ctx);
    expect(notices.length).toBe(1);
    expect(notices[0]!.msg).toContain("Duplicate file-opener");
  });

  it("lists deduplicated entries from the latest assistant text reply, collapses bare entries, and opens selected item once", async () => {
    writeFileSync(
      cfgPath,
      JSON.stringify({ version: 1, associations: { ".ts": "cursor" } }),
      "utf8",
    );

    const bus = new FakeEventBus();
    const pi = createFakePi(bus);
    const launched: Invocation[] = [];
    createFileOpenerExtension({
      getConfigPath: () => cfgPath,
      run: async (call) => {
        launched.push(call);
        return { ok: true, value: undefined };
      },
    })(pi as never);

    const entries = [
      {
        id: "old-1",
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "Old reply README.md" }] },
      },
      {
        id: "latest-1",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Internal thinking README.md" },
            {
              type: "text",
              text: "Check src/main.ts, then `src/main.ts:42`, then [again](./src/main.ts#L42), and `src/main.ts:99` plus README.md and missing.ts.",
            },
          ],
        },
      },
      // Tool-only trailing assistant turn without text should be skipped in favor of latest text reply?
      // Wait: latest assistant reply with text is `latest-1`.
      {
        id: "tool-only",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }] },
      },
    ];

    const notices: string[] = [];
    let presentedOptions: string[] = [];
    let pickIndex = 0;

    const ctx = {
      mode: "tui",
      hasUI: true,
      cwd,
      sessionManager: { getCwd: () => cwd, buildContextEntries: () => entries },
      ui: {
        notify: (msg: string) => notices.push(msg),
        setWidget: () => {},
        select: async (_title: string, options: string[]) => {
          presentedOptions = options;
          return pickIndex >= 0 ? options[pickIndex] : undefined;
        },
      },
    };

    pi.emit("session_start", { reason: "startup" }, ctx);

    // Invoke `/open` -> selects item 0 (`src/main.ts:42`)
    await pi.commands.get("open")!.handler("", ctx);
    expect(presentedOptions).toEqual([
      "01  src/main.ts:42  ·  cursor",
      "02  src/main.ts:99  ·  cursor",
      "03  README.md  ·  system",
    ]);
    expect(launched.length).toBe(1);
    expect(launched[0]!.argv[0]).toMatch(/^cursor:\/\/file\/.*src\/main\.ts:42$/);

    // Esc / cancel launches nothing.
    pickIndex = -1;
    await pi.commands.get("open")!.handler("", ctx);
    expect(launched.length).toBe(1);

    // `/open config` and `/open reload` work; broken reload preserves previous valid config.
    await pi.commands.get("open")!.handler("config", ctx);
    expect(notices[notices.length - 1]).toContain("associations=1");

    writeFileSync(cfgPath, "{ broken json", "utf8");
    await pi.commands.get("open")!.handler("reload", ctx);
    expect(notices[notices.length - 1]).toContain("reload failed");

    // Previous valid config still active after failed reload!
    pickIndex = 0;
    await pi.commands.get("open")!.handler("", ctx);
    expect(launched.length).toBe(2);
    expect(launched[1]!.argv[0]).toMatch(/^cursor:\/\/file\/.*src\/main\.ts:42$/);

    // Reject unknown arguments cleanly without launching anything.
    await pi.commands.get("open")!.handler("src/main.ts", ctx);
    expect(notices[notices.length - 1]).toContain("Usage: /open");
    expect(launched.length).toBe(2);

    // Non-TUI mode never launches external programs.
    await pi.commands.get("open")!.handler("", { ...ctx, mode: "print" });
    expect(launched.length).toBe(2);

    pi.emit("session_shutdown");
  });
});
