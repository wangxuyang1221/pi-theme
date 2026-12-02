import assert from "node:assert/strict";
import { test } from "vitest";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { getThemeByName } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { CODEX_WORKING_FRAME_MS, WORKING_FRAME_MS, Working, WorkingActivity, workingFrameKey } from "../src/working.js";
import { CodexFooter } from "../src/footer.js";
import { bindingText } from "../../../shared/ui/keybinding-hints.js";
import { withEnv } from "../../../test-support/env.js";
import { TestKeybindingsManager } from "../../../test-support/keybindings.js";

const theme = getThemeByName("dark")!;
const defaultInterruptKey = () => bindingText(new TestKeybindingsManager(), "app.interrupt", { shortEscape: true });

test("working renders shimmering bullet, whole-grapheme summary_shimmer, and elapsed time until settlement", () => {
  let now = 0;
  const activity = new WorkingActivity(() => now);
  const working = new Working(activity, () => theme, defaultInterruptKey);
  assert.deepEqual(working.render(100), []);
  activity.start();

  const frame0 = working.render(100)[0]!;
  assert.match(stripTerminalSequences(frame0), /^• Working \(0s • esc to interrupt\)$/u);
  assert.ok(frame0.includes(theme.fg("dim", "(0s • ") + theme.fg("muted", "esc") + theme.fg("dim", " to interrupt)")));

  // Bullet shimmer advances across its 2s 21-step sweep; summary_shimmer sweeps at 600ms..1600ms.
  now = 800;
  const duringSweep = working.render(100)[0]!;
  assert.notEqual(duringSweep, frame0);
  now = 1000;
  const midSweep = working.render(100)[0]!;
  assert.notEqual(midSweep, duringSweep);

  now = 65_000; activity.start();
  for (const width of [1, 2, 3, 5, 8, 12, 16, 24, 32, 40, 48, 80, 100]) {
    const lines = working.render(width);
    assert.equal(lines.length, 1);
    assert.ok(visibleWidth(lines[0]!) <= width);
  }
  // Truncates cleanly with ellipsis instead of a hardcoded 40-column cutoff.
  assert.match(stripTerminalSequences(working.render(32)[0]!), /• Working \(1m 05s/u);

  activity.stop();
  assert.deepEqual(working.render(100), []);
  assert.equal(activity.label(), undefined);
});

test("working separates reduced motion from NO_COLOR and blinks on 256-color", () => {
  let now = 0;
  const activity = new WorkingActivity(() => now);
  activity.start();

  // Reduced motion omits bullet and trailing space (ReducedMotionIndicator::Hidden).
  withEnv({ CODEX_REDUCED_MOTION: "1" }, () => {
    const reduced = new Working(activity, () => theme, defaultInterruptKey);
    assert.equal(stripTerminalSequences(reduced.render(100)[0]!), "Working (0s • esc to interrupt)");
    assert.equal(workingFrameKey(0), "r:0");
    assert.equal(workingFrameKey(999), "r:0");
    assert.equal(workingFrameKey(1000), "r:1");
  });

  // NO_COLOR disables custom truecolor escapes without turning on reduced motion.
  withEnv({ CODEX_REDUCED_MOTION: undefined, NO_COLOR: "1" }, () => {
    const noColor = new Working(activity, () => theme, defaultInterruptKey);
    now = 0;
    assert.ok(stripTerminalSequences(noColor.render(100)[0]!).startsWith("• Working "));
    now = 600;
    assert.ok(stripTerminalSequences(noColor.render(100)[0]!).startsWith("◦ Working "));
  });

  // 256-color blinks • / ◦ every 600ms and uses static dim Working header.
  const theme256 = Object.assign(Object.create(theme), { getColorMode: () => "256color" });
  const lowColor = new Working(activity, () => theme256, defaultInterruptKey);
  now = 0;
  assert.ok(stripTerminalSequences(lowColor.render(100)[0]!).startsWith("• Working "));
  now = 600;
  assert.ok(stripTerminalSequences(lowColor.render(100)[0]!).startsWith("◦ Working "));
});

test("rate occupies the first footer row while the status row retains its full width", () => {
  let rate: string | undefined;
  const footer = new CodexFooter({ cwd: "/workspace/pi-ext", getModelId: () => "gpt-test", getThinkingLevel: () => "high",
    getContextUsage: () => ({ percent: 12 }), getBranch: () => "main", getTheme: () => theme,
    getExtensionStatuses: () => new Map([["status", "Status: active | long status with useful details"]]),
    getRate: () => rate,
  });
  const before = footer.render(100);
  rate = "-- t/s";
  const waiting = footer.render(100);
  assert.ok(waiting[0]!.includes(theme.fg("dim", "     -- t/s ")));
  rate = "≈1.2k t/s";
  const active = footer.render(100);
  assert.equal(active.length, 2);
  assert.equal(active[1], before[1]);
  assert.ok(active[0]!.includes(theme.fg("muted", "  ≈1.2k t/s ")));
  assert.match(stripTerminalSequences(active[0]!), /≈1\.2k t\/s\s*$/u);
  assert.match(stripTerminalSequences(active[0]!), /gpt-test high/u);
  for (let width = 1; width <= 100; width++) {
    const lines = footer.render(width);
    assert.equal(lines.length, 2);
    assert.ok(lines.every(line => visibleWidth(line) <= width));
    if ([32, 40, 100].includes(width)) assert.match(stripTerminalSequences(lines[0]!), /≈1\.2k t\/s/u);
  }
  rate = undefined; assert.deepEqual(footer.render(100), before);
});

test("workingFrameKey tracks exact shimmer boundaries and elapsed time formats over long tasks", () => {
  let now = 0;
  const activity = new WorkingActivity(() => now); activity.start();
  const working = new Working(activity, () => theme, defaultInterruptKey);
  for (const [time, label] of [[59000, "59s"], [60000, "1m 00s"], [3599000, "59m 59s"], [3600000, "1h 00m 00s"], [3661000, "1h 01m 01s"]] as const) {
    now = time; assert.ok(stripTerminalSequences(working.render(120)[0]!).includes(`(${label} • esc to interrupt)`));
  }
  assert.equal(WORKING_FRAME_MS, 80);
  assert.equal(CODEX_WORKING_FRAME_MS, 40);
  // Boundary transitions: 0, 599/600 (shimmer start), 1599/1600 (shimmer end), 4599/4600 (next cycle).
  assert.notEqual(workingFrameKey(599), workingFrameKey(600));
  assert.notEqual(workingFrameKey(1599), workingFrameKey(1600));
  assert.notEqual(workingFrameKey(4599), workingFrameKey(4600));
  assert.equal(workingFrameKey(0).split(":")[2], "-1");
  assert.equal(workingFrameKey(600).split(":")[2], "0");
  assert.equal(workingFrameKey(1600).split(":")[2], "-1");
  assert.equal(workingFrameKey(4600).split(":")[2], "0");
  assert.deepEqual(working.render(0), []);
  assert.deepEqual(working.render(Number.NaN), []);
  now = -1; assert.equal(activity.elapsed(), 0);
  activity.stop(); now = 5000; activity.start(); now = 6000;
  assert.equal(activity.elapsed(), 1000);
  assert.match(stripTerminalSequences(working.render(40)[0]!), /esc to interrupt/u);
});

test("workingFrameKey only changes when the rendered Working row can change in every color mode", () => {
  const themeTrue = Object.assign(Object.create(theme), { getColorMode: () => "truecolor" }) as typeof theme;
  const theme256 = Object.assign(Object.create(theme), { getColorMode: () => "256color" }) as typeof theme;
  const scenarios = [
    { name: "truecolor", theme: themeTrue, env: { NO_COLOR: undefined } },
    { name: "256color", theme: theme256, env: { NO_COLOR: undefined } },
    { name: "NO_COLOR", theme: themeTrue, env: { NO_COLOR: "1" } },
  ] as const;
  const transitions: Record<string, { themed: number; themeless: number }> = {};
  for (const scenario of scenarios) {
    withEnv({ CODEX_REDUCED_MOTION: undefined, REDUCED_MOTION: undefined, ...scenario.env }, () => {
      let now = 0;
      const activity = new WorkingActivity(() => now); activity.start();
      const working = new Working(activity, () => scenario.theme, defaultInterruptKey);
      const counts = { themed: 0, themeless: 0 };
      let prev: { themed: string; themeless: string; frame: string } | undefined;
      for (let t = 0; t <= 10_000; t += CODEX_WORKING_FRAME_MS) {
        now = t;
        const frame = working.render(120)[0]!;
        const themed = workingFrameKey(t, scenario.theme);
        const themeless = workingFrameKey(t);
        assert.equal(themed.split(":").length, 4, `${scenario.name} key shape at ${t}ms`);
        if (prev) {
          if (themed === prev.themed) assert.equal(frame, prev.frame, `${scenario.name} themed key hid a change at ${t}ms`);
          else counts.themed++;
          if (themeless === prev.themeless) assert.equal(frame, prev.frame, `${scenario.name} themeless key hid a change at ${t}ms`);
          else counts.themeless++;
        }
        prev = { themed, themeless, frame };
      }
      transitions[scenario.name] = counts;
    });
  }
  assert.ok(transitions.truecolor!.themed <= 115, `truecolor transitions ${transitions.truecolor!.themed}`);
  assert.ok(transitions["256color"]!.themed < transitions.truecolor!.themed);
  assert.ok(transitions.NO_COLOR!.themed < transitions.truecolor!.themed);
  // Blink still drives repaints outside truecolor.
  assert.notEqual(workingFrameKey(0, theme256), workingFrameKey(600, theme256));
});

test("working follows remapped, multi-key, unbound, and missing interrupt bindings without overflow", () => {
  let now = 0;
  const activity = new WorkingActivity(() => now);
  activity.start();

  // Without a key source, Working omits the interrupt hint instead of assuming esc.
  const withoutSource = new Working(activity, () => theme);
  const bare = stripTerminalSequences(withoutSource.render(100)[0]!);
  assert.match(bare, /^• Working \(0s\)$/u);
  assert.doesNotMatch(bare, /interrupt/u);

  const manager = new TestKeybindingsManager({ "app.interrupt": "f8" });
  const working = new Working(activity, () => theme, () => bindingText(manager, "app.interrupt", { shortEscape: true }));
  assert.match(stripTerminalSequences(working.render(100)[0]!), /^• Working \(0s • f8 to interrupt\)$/u);
  assert.ok(visibleWidth(working.render(24)[0]!) <= 24);

  // In-place manager updates (such as /reload) apply on the very next render.
  manager.setUserBindings({ "app.interrupt": ["escape", "ctrl+shift+backspace"] });
  const multi = working.render(40)[0]!;
  assert.ok(visibleWidth(multi) <= 40);
  assert.match(stripTerminalSequences(working.render(100)[0]!), /• Working \(0s • esc\/ctrl\+shift\+backspace to interrupt\)/u);

  manager.setUserBindings({ "app.interrupt": [] });
  const unbound = stripTerminalSequences(working.render(100)[0]!);
  assert.match(unbound, /^• Working \(0s\)$/u);
  assert.doesNotMatch(unbound, /interrupt/u);
});
