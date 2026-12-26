#!/usr/bin/env node
/**
 * Host-frame and retained-heap probes. Run each workload in a fresh process with
 * pnpm exec node --expose-gc scripts/bench-theme-host.mjs frames|write|mounted|bash|host-wrap|resize [theme-id].
 * Rendering reaches the stock Pi screen diff, but the terminal only counts output.
 */
import "./bench-theme-env.mjs";
import { ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, TuiAltScreen, TuiMainScreen, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { createChatViewport } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js";
import {
  emitTextDelta, THEME_SPECS, VirtualClock, buildFixtureBank, createThemeSession, initHostRuntime, loadThemeBundle, populateRealisticSession,
} from "./bench-themes-harness.mjs";

const [workload = "frames", selected] = process.argv.slice(2);
if (!global.gc) throw new Error("Run with --expose-gc");
if (!["frames", "write", "mounted", "bash", "host-wrap", "resize"].includes(workload)) throw new Error("Unknown workload");
const specs = THEME_SPECS.filter(spec => !selected || spec.id === selected);
if (!specs.length || (workload !== "frames" && specs.length !== 1)) {
  throw new Error("Select one theme for an isolated measurement: " + THEME_SPECS.map(s => s.id).join(", "));
}

function tool(session, name, id, args) {
  const component = new ToolExecutionComponent(name, id, args, { showImages: false, outputPad: 1 },
    session.resolveToolDefinition(name), session.tui, session.ctx.cwd);
  component.setArgsComplete();
  component.markExecutionStarted();
  component.setExpanded(true);
  return component;
}

function result(text, details) {
  return { content: [{ type: "text", text }], details, isError: false };
}

function stats(samples) {
  const sorted = samples.slice().sort((a, b) => a - b);
  return {
    samples: samples.length,
    meanMs: samples.reduce((a, b) => a + b, 0) / samples.length,
    p95Ms: sorted[Math.ceil(samples.length * 0.95) - 1],
  };
}

function container(...children) {
  const group = new Container();
  for (const child of children) group.addChild(child);
  return group;
}

function measureFrames(session, fixtures, clock, fullscreen, streaming) {
  const state = populateRealisticSession(session, fixtures);
  let outputChars = 0;
  const terminal = {
    columns: 120, rows: 40,
    start() {}, stop() {}, showCursor() {}, hideCursor() {},
    write(text) { outputChars += text.length; },
  };
  const screen = fullscreen ? new TuiAltScreen(terminal, false) : new TuiMainScreen(terminal, false);
  const history = [session.header, ...state.transcript.map(item => item.component)];
  const bash = streaming && tool(session, "bash", "frame-bash", { command: "pnpm run check" });
  if (bash) history.push(bash);
  if (fullscreen) {
    const viewport = createChatViewport({
      document: container(...history), pendingMessages: container(), status: container(session.working),
      editor: container(session.editor), footer: container(session.footer),
    });
    screen.setLayoutRoot(viewport.root);
  } else {
    for (const child of [...history, session.working, session.editor, session.footer]) screen.addChild(child);
  }
  screen.start();
  try {
    screen.renderNow();
    global.gc();
    outputChars = 0;
    const elapsed = [];
    const count = bash ? Math.ceil(fixtures.bashAnsiLines.length / 4) : 100;
    for (let i = 0; i < count; i++) {
      clock.advance(40);
      const update = bash && result(fixtures.bashAnsiLines.slice(0, (i + 1) * 4).join("\n"));
      const start = process.hrtime.bigint();
      if (bash) bash.updateResult(update, i < count - 1);
      else if (i % 5 === 0) emitTextDelta(session, state.liveMsg, "steady frame token chunk");
      screen.renderNow();
      elapsed.push(Number(process.hrtime.bigint() - start) / 1e6);
    }
    if (!outputChars) throw new Error("No terminal output during measurement");
    return { elapsed, outputChars };
  } finally {
    screen.stop();
  }
}

function write(session, index) {
  const line = "test text " + index;
  const lines = 3800;
  const component = tool(session, "write", "write-" + index, { path: "app" + index + ".ts", content: (line + "\n").repeat(lines) });
  const patch = "@@ -0,0 +1," + lines + " @@\n" + ("+" + line + "\n").repeat(lines);
  component.updateResult(result("ok", { codexWrite: { version: 1, action: "Added", patch } }), false);
  return component;
}

async function heapMiB() {
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < 3; i++) global.gc();
  return process.memoryUsage().heapUsed / 2 ** 20;
}

function longLine(session) {
  const bash = workload === "bash" && tool(session, "bash", "long-line", { command: "log" });
  for (let i = 1; i <= 400; i++) {
    const line = "中" + "some data ".repeat(10 * i);
    if (bash) {
      bash.updateResult(result("header\n" + line), i !== 400);
      bash.render(96);
    } else {
      wrapTextWithAnsi(line, 88);
    }
  }
}

function patches(session, mounted) {
  const rows = [];
  for (let i = 0; i < 64; i++) {
    const row = write(session, i);
    row.render(96);
    if (mounted) rows.push(row);
  }
  return rows;
}

async function stress(create) {
  let session = create();
  if (workload === "resize") {
    const elapsed = [];
    try {
      for (let i = -2; i < 8; i++) {
        const component = write(session, i);
        component.render(120);
        for (let width = 119; width >= 100; width--) {
          const start = process.hrtime.bigint();
          component.render(width);
          if (i >= 0) elapsed.push(Number(process.hrtime.bigint() - start) / 1e6);
        }
      }
      return stats(elapsed);
    } finally {
      session.dispose();
    }
  }
  const beforeMiB = await heapMiB();
  const rows = workload === "write" || workload === "mounted"
    ? patches(session, workload === "mounted")
    : longLine(session);
  const liveMiB = await heapMiB();
  if (rows) rows.length = 0;
  session.dispose();
  session = undefined;
  return { beforeMiB, liveMiB, disposedMiB: await heapMiB() };
}

const host = await initHostRuntime();
const clock = new VirtualClock();
if (workload === "frames") clock.install();
try {
  for (const spec of specs) {
    const extension = (await import(spec.distPath)).default;
    const themes = loadThemeBundle(host, spec);
    const create = () => createThemeSession(extension, spec, themes, host);
    const report = { theme: spec.id, workload };
    if (workload === "frames") {
      const fixtures = buildFixtureBank();
      for (const fullscreen of [false, true]) {
        for (const streaming of [false, true]) {
          const samples = [];
          let chars;
          for (let run = -1; run < 3; run++) {
            clock.reset(1000);
            const session = create();
            try {
              const { elapsed, outputChars } = measureFrames(session, fixtures, clock, fullscreen, streaming);
              if (run >= 0) samples.push(...elapsed);
              chars = outputChars;
            } finally {
              session.dispose();
            }
          }
          console.log(JSON.stringify({ ...report, fullscreen, streaming, chars, ...stats(samples) }));
        }
      }
    } else {
      console.log(JSON.stringify({ ...report, ...await stress(create) }));
    }
  }
} finally {
  if (workload === "frames") clock.uninstall();
}
