import { Markdown, type TUI } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { bindScreens, unwrapRendererReceiver } from "../src/fullscreen.js";
import type { OpenPlan } from "../src/model.js";

function makePlan(real: string, line?: number): OpenPlan {
  return {
    ref: {
      origin: "plain",
      raw: line ? `${real}:${line}` : real,
      path: real,
      ...(line ? { place: { kind: "line", line } } : {}),
    },
    file: {
      absolute: real,
      real,
      id: { dev: 1n, ino: 2n, mtimeNs: 3n, size: 4n },
      access: "view",
    },
    match: { id: "cursor", kind: "editor", editor: { uri: { file: "cursor://file{uriPath}" } } },
    revision: 1,
    regularUrl: `cursor://file${real}${line ? `:${line}` : ""}`,
    action: { kind: "uri", url: `cursor://file${real}${line ? `:${line}` : ""}` },
  };
}

/**
 * Mirror Pi 1.11.0's `createInteractiveTuiReference` Proxy semantics:
 * every `get` of a function property returns a brand-new bound closure.
 */
function makeInteractiveTuiProxy(getRenderer: () => Record<string, unknown>): TUI {
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        const renderer = getRenderer();
        const value = Reflect.get(renderer, prop, renderer);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => Reflect.apply(value as (...a: unknown[]) => unknown, getRenderer(), args);
      },
      set: (_target, prop, value) => Reflect.set(getRenderer(), prop, value, getRenderer()),
      has: (_target, prop) => Reflect.has(getRenderer(), prop),
      getPrototypeOf: () => Reflect.getPrototypeOf(getRenderer()),
    },
  ) as unknown as TUI;
}

describe("file-opener fullscreen interception", () => {
  it("unwraps the real receiver behind Pi's Proxy, handles mode switches, double-clicks, and external URLs", () => {
    const externalCalls: string[] = [];
    const openedPlans: OpenPlan[] = [];
    let modeChanges = 0;

    let clock = 10_000;
    const timers: Array<{ id: number; at: number; fn: () => void; cancelled: boolean }> = [];
    let nextTimerId = 1;

    const schedule = (fn: () => void, ms: number) => {
      const entry = { id: nextTimerId++, at: clock + ms, fn, cancelled: false };
      timers.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    };
    const cancelSchedule = (handle: ReturnType<typeof setTimeout>) => {
      (handle as unknown as { cancelled: boolean }).cancelled = true;
    };
    const advance = (ms: number) => {
      clock += ms;
      for (const t of [...timers]) {
        if (!t.cancelled && t.at <= clock) {
          t.cancelled = true;
          t.fn();
        }
      }
    };

    const mainRenderer: Record<string, unknown> = { mode: "regular", children: [] };
    const altRenderer1: Record<string, unknown> = {
      mode: "fullscreen",
      children: [],
      lastClick: undefined,
      hasActiveSelection: () => false,
      openUrl: (url: string) => externalCalls.push(url),
    };
    const origAlt1OpenUrl = altRenderer1.openUrl;

    let currentRenderer = mainRenderer;
    const tui = makeInteractiveTuiProxy(() => currentRenderer);
    expect(unwrapRendererReceiver(tui)).toBe(mainRenderer);

    const screens = bindScreens(
      tui,
      (p) => openedPlans.push(p),
      () => { modeChanges++; },
      { now: () => clock, schedule, cancelSchedule },
    );

    const md = new Markdown("test", 0, 0, {
      heading: (s) => s, link: (s) => s, linkUrl: (s) => s, code: (s) => s, codeBlock: (s) => s,
      codeBlockBorder: (s) => s, quote: (s) => s, quoteBorder: (s) => s, hr: (s) => s,
      listBullet: (s) => s, bold: (s) => s, italic: (s) => s, strikethrough: (s) => s, underline: (s) => s,
    });

    // Regular mode: no fullscreen hook or opaque URLs.
    expect(screens.mode).toBe("regular");
    expect(screens.issue(md, makePlan("/repo/a.ts", 42))).toBeUndefined();

    // Switch regular -> fullscreen
    currentRenderer = altRenderer1;
    expect(screens.sync()).toBe(true);
    expect(screens.mode).toBe("fullscreen");
    expect(screens.fullscreenHookActive).toBe(true);
    expect(modeChanges).toBe(1);

    // Repeated sync does NOT stack wrappers.
    expect(screens.sync()).toBe(false);
    expect(screens.sync()).toBe(false);

    const url42 = screens.issue(md, makePlan("/repo/a.ts", 42))!;
    const url99 = screens.issue(md, makePlan("/repo/a.ts", 99))!;
    expect(url42).not.toBe(url99);
    const updated = makePlan("/repo/a.ts", 42);
    expect(screens.issue(md, updated)).toBe(url42);
    const file = { ...updated.file, id: { ...updated.file.id, mtimeNs: 4n } };
    const updatedUrl = screens.issue(md, { ...updated, file });
    expect(updatedUrl).toBeDefined();
    expect(updatedUrl).not.toBe(url42);

    // External URL delegates synchronously once to original openUrl.
    (altRenderer1.openUrl as (u: string) => void)("https://pi.dev");
    expect(externalCalls).toEqual(["https://pi.dev"]);

    // Forged/unknown private scheme URL is rejected silently and never hits external openUrl.
    (altRenderer1.openUrl as (u: string) => void)("pi-file-opener://forged/0/999");
    expect(externalCalls).toEqual(["https://pi.dev"]);

    // Double-click word selection: click #1 at t=10000, click #2 replaces lastClick & selects word at t=10200 -> 0 launches!
    altRenderer1.lastClick = { timestamp: clock, count: 1 };
    (altRenderer1.openUrl as (u: string) => void)(url42);
    advance(200);
    altRenderer1.lastClick = { timestamp: clock, count: 2 };
    altRenderer1.hasActiveSelection = () => true;
    advance(400);
    expect(openedPlans.length).toBe(0);

    // Clean single click: fires after 501ms with exact plan (:99).
    altRenderer1.hasActiveSelection = () => false;
    altRenderer1.lastClick = { timestamp: clock, count: 1 };
    (altRenderer1.openUrl as (u: string) => void)(url99);
    advance(500);
    expect(openedPlans.length).toBe(0);
    advance(1);
    expect(openedPlans.length).toBe(1);
    expect(openedPlans[0]!.ref.place).toEqual({ kind: "line", line: 99 });

    // Switch fullscreen -> regular restores original openUrl and invalidates old opaque URLs.
    currentRenderer = mainRenderer;
    expect(screens.sync()).toBe(true);
    expect(altRenderer1.openUrl).toBe(origAlt1OpenUrl);
    expect(screens.mode).toBe("regular");

    // Switch back to a fresh fullscreen renderer instance.
    const altRenderer2: Record<string, unknown> = {
      mode: "fullscreen",
      children: [],
      lastClick: undefined,
      hasActiveSelection: () => false,
      openUrl: (url: string) => externalCalls.push(url),
    };
    const origAlt2OpenUrl = altRenderer2.openUrl;
    currentRenderer = altRenderer2;
    expect(screens.sync()).toBe(true);
    expect(screens.fullscreenHookActive).toBe(true);

    // Old url99 from previous viewGeneration is rejected.
    (altRenderer2.openUrl as (u: string) => void)(url99);
    advance(600);
    expect(openedPlans.length).toBe(1);

    // Dispose cleanly restores altRenderer2.openUrl.
    screens.dispose();
    expect(altRenderer2.openUrl).toBe(origAlt2OpenUrl);
  });
});
