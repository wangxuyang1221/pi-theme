#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import "./bench-theme-env.mjs";

const {
  AssistantMessageComponent,
  ToolExecutionComponent,
  VERSION,
  generateDiffString,
  getMarkdownTheme,
} = await import("@earendil-works/pi-coding-agent");
const {
  BENCH_CWD,
  BENCH_HOME,
  THEME_SPECS,
  emitTextDelta,
  VirtualClock,
  buildFixtureBank,
  createThemeSession,
  initHostRuntime,
  loadThemeBundle,
  populateRealisticSession,
} = await import("./bench-themes-harness.mjs");

const ALL_WORKLOADS = [
  "cold_startup",
  "cold_render_and_resize",
  "steady_frame_render",
  "streaming_burst",
  "typing_burst",
  "theme_switch",
];

function parseArgs(argv) {
  const opts = {
    themes: THEME_SPECS.map((s) => s.id),
    workloads: [...ALL_WORKLOADS],
    runs: 5,
    warmup: 1,
    snapshotPath: undefined,
    verifySnapshotPath: undefined,
    jsonPath: undefined,
    skipBench: false,
    breakdown: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--themes") {
      opts.themes = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg === "--workloads" || arg === "--only") {
      opts.workloads = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg === "--runs") {
      opts.runs = Number(argv[++i]);
    } else if (arg === "--warmup") {
      opts.warmup = Number(argv[++i]);
    } else if (arg === "--snapshot") {
      opts.snapshotPath = resolve(argv[++i]);
    } else if (arg === "--verify-snapshot") {
      opts.verifySnapshotPath = resolve(argv[++i]);
    } else if (arg === "--json") {
      opts.jsonPath = resolve(argv[++i]);
    } else if (arg === "--snapshot-only") {
      opts.skipBench = true;
    } else if (arg === "--no-breakdown") {
      opts.breakdown = false;
    } else if (arg === "--help" || arg === "-h") {
      console.log([
        "Usage: node [--expose-gc] scripts/bench-themes.mjs [options]",
        "  --themes <csv>             Subset of: codex-ui,claude-code-ui,antigravity-ui",
        "  --workloads|--only <csv>   Subset of workloads",
        "  --runs <n>                 Measured runs per workload (default: 5)",
        "  --warmup <n>               Warmup runs per workload (default: 1)",
        "  --snapshot <path>          Capture byte-exact render snapshot JSON",
        "  --verify-snapshot <path>   Verify 100% byte-exact match against snapshot JSON",
        "  --snapshot-only            Skip timing benchmarks and only run snapshot/verify",
        "  --json <path>              Write full benchmark results JSON",
        "  --no-breakdown             Disable per-component timers and table",
      ].join("\n"));
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!Number.isInteger(opts.runs) || opts.runs < 1 || !Number.isInteger(opts.warmup) || opts.warmup < 0) throw new Error("Expected integer counts");
  if (!opts.workloads.length) throw new Error("Select at least one workload");
  if (opts.skipBench && !opts.snapshotPath && !opts.verifySnapshotPath) throw new Error("Missing snapshot path");
  if (opts.snapshotPath && opts.verifySnapshotPath) throw new Error("Capture and verification must run separately");
  return opts;
}

function nowNs() {
  return process.hrtime.bigint();
}

function nsToMs(ns) {
  return Number(ns) / 1e6;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeSamples(samplesMs, runMeansMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const meanMs = sorted.length > 0 ? sum / sorted.length : 0;
  const p50Ms = percentile(sorted, 50);
  const p95Ms = percentile(sorted, 95);
  const p99Ms = percentile(sorted, 99);
  const minMs = sorted[0] ?? 0;
  const maxMs = sorted[sorted.length - 1] ?? 0;

  let cvPct = 0;
  if (runMeansMs.length > 1) {
    const rm = runMeansMs.reduce((a, b) => a + b, 0) / runMeansMs.length;
    const variance = runMeansMs.reduce((a, b) => a + (b - rm) ** 2, 0) / runMeansMs.length;
    cvPct = rm > 0 ? (Math.sqrt(variance) / rm) * 100 : 0;
  }

  return {
    samples: sorted.length,
    meanMs: +meanMs.toFixed(4),
    p50Ms: +p50Ms.toFixed(4),
    p95Ms: +p95Ms.toFixed(4),
    p99Ms: +p99Ms.toFixed(4),
    minMs: +minMs.toFixed(4),
    maxMs: +maxMs.toFixed(4),
    cvPct: +cvPct.toFixed(2),
    runMeansMs: runMeansMs.map((v) => +v.toFixed(4)),
  };
}

function maybeGc() {
  if (typeof globalThis.gc === "function") {
    globalThis.gc();
  }
}

function hashLines(lines) {
  const hash = createHash("sha256");
  hash.update(`count:${lines.length}\n`);
  for (const line of lines) {
    const buf = Buffer.from(line, "utf8");
    hash.update(`${buf.length}:`);
    hash.update(buf);
    hash.update("\n");
  }
  return hash.digest("hex");
}

function withColorMode(noColor, run) {
  if (noColor) process.env.NO_COLOR = "1";
  try {
    run();
  } finally {
    delete process.env.NO_COLOR;
  }
}

let coldImportSeq = 0;

async function benchmarkColdStartup(spec, themes, themeModule, clock, runs, warmup) {
  const samples = [];
  const runMeans = [];
  const baseUrl = pathToFileURL(spec.distPath).href;

  for (let r = -warmup; r < runs; r++) {
    clock.reset(0);
    maybeGc();
    const t0 = nowNs();
    const mod = await import(`${baseUrl}?cold=${++coldImportSeq}`);
    const session = createThemeSession(mod.default, spec, themes, themeModule);
    const hLines = session.header.render(120);
    const eLines = session.editor.render(120);
    const fLines = session.footer.render(120);
    const elapsedMs = nsToMs(nowNs() - t0);
    // Prevent dead-code elimination
    if (hLines.length + eLines.length + fLines.length === 0) {
      throw new Error(`Empty initial chrome render for ${spec.id}`);
    }
    session.dispose();
    if (r >= 0) {
      samples.push(elapsedMs);
      runMeans.push(elapsedMs);
    }
  }
  return {
    unit: "ms/startup",
    stats: summarizeSamples(samples, runMeans),
  };
}

// Use one traversal for cold paint, steady frames and palette switches. Disable
// per-component timers for comparisons so clock reads do not dominate small frames.
function components(session, state) {
  const chrome = ["header", "working", "editor", "footer"]
    .map(category => ({ category, component: session[category] }))
    .filter(item => item.component);
  return chrome.concat(state.transcript);
}

function renderComponents(entries, width, categories) {
  let lines = 0;
  for (const { component, category } of entries) {
    const start = categories ? nowNs() : 0n;
    lines += component.render(width).length;
    if (categories) categories.set(category, (categories.get(category) ?? 0n) + nowNs() - start);
  }
  if (!lines) throw new Error("Empty component pass");
}

async function benchmarkColdRenderAndResize(spec, themes, themeModule, fixtures, clock, runs, warmup, breakdown) {
  const samples = [];
  const runMeans = [];
  const passTotals = { cold120: 0, resize100: 0, resize80: 0 };
  const categoryNs = new Map();
  let measuredCount = 0;
  const baseUrl = pathToFileURL(spec.distPath).href;


  for (let r = -warmup; r < runs; r++) {
    clock.reset(1000);
    // Reset extension-local state only. Node, Pi and their caches stay warm.
    const freshMod = await import(`${baseUrl}?coldrender=${++coldImportSeq}`);
    const session = createThemeSession(freshMod.default, spec, themes, themeModule);
    const state = populateRealisticSession(session, fixtures);

    maybeGc();

    const entries = components(session, state);
    const measurePass = (width, recordBreakdown) => {
      const p0 = nowNs();
      renderComponents(entries, width, recordBreakdown && breakdown ? categoryNs : undefined);
      return nsToMs(nowNs() - p0);
    };

    const record = r >= 0;
    const cold120 = measurePass(120, record);
    const resize100 = measurePass(100, record);
    const resize80 = measurePass(80, record);
    const totalMs = cold120 + resize100 + resize80;
    session.dispose();

    if (record) {
      measuredCount++;
      samples.push(totalMs);
      runMeans.push(totalMs);
      passTotals.cold120 += cold120;
      passTotals.resize100 += resize100;
      passTotals.resize80 += resize80;
    }
  }

  const breakdownMs = {};
  for (const [cat, ns] of [...categoryNs.entries()].sort((a, b) => Number(b[1] - a[1]))) {
    breakdownMs[cat] = +(nsToMs(ns) / Math.max(1, measuredCount)).toFixed(3);
  }

  return {
    unit: "ms/cycle (120+100+80)",
    stats: summarizeSamples(samples, runMeans),
    passesMs: {
      cold120: +(passTotals.cold120 / Math.max(1, measuredCount)).toFixed(3),
      resize100: +(passTotals.resize100 / Math.max(1, measuredCount)).toFixed(3),
      resize80: +(passTotals.resize80 / Math.max(1, measuredCount)).toFixed(3),
    },
    breakdownMs,
  };
}

function benchmarkSteadyFrameRender(extensionFn, spec, themes, themeModule, fixtures, clock, runs, warmup, breakdown) {
  const FRAMES = 200;
  const samples = [];
  const runMeans = [];
  const categoryNs = new Map();
  let totalFrames = 0;


  for (let r = -warmup; r < runs; r++) {
    clock.reset(1000);
    const session = createThemeSession(extensionFn, spec, themes, themeModule);
    const state = populateRealisticSession(session, fixtures);

    const entries = components(session, state);
    renderComponents(entries, 120);

    maybeGc();
    const record = r >= 0;
    let runSumMs = 0;

    for (let f = 0; f < FRAMES; f++) {
      clock.advance(40);
      if (f % 5 === 0) {
        emitTextDelta(session, state.liveMsg, "steady frame token chunk");
      }

      const f0 = nowNs();
      renderComponents(entries, 120, record && breakdown ? categoryNs : undefined);
      const frameMs = nsToMs(nowNs() - f0);
      if (record) {
        samples.push(frameMs);
        runSumMs += frameMs;
        totalFrames++;
      }
    }

    session.dispose();

    if (record) {
      runMeans.push(runSumMs / FRAMES);
    }
  }

  const breakdownMs = {};
  for (const [cat, ns] of [...categoryNs.entries()].sort((a, b) => Number(b[1] - a[1]))) {
    breakdownMs[cat] = +(nsToMs(ns) / Math.max(1, totalFrames)).toFixed(4);
  }

  return {
    unit: "ms/component pass",
    framesPerRun: FRAMES,
    stats: summarizeSamples(samples, runMeans),
    breakdownMs,
  };
}

function benchmarkStreamingBurst(extensionFn, spec, themes, themeModule, fixtures, clock, runs, warmup) {
  const samples = [];
  const runMeans = [];
  const kindTotals = { bash: 0, edit_write: 0, codemode: 0, assistant: 0 };
  let measuredRuns = 0;

  for (let r = -warmup; r < runs; r++) {
    clock.reset(2000);
    const session = createThemeSession(extensionFn, spec, themes, themeModule);
    const state = populateRealisticSession(session, fixtures);
    const mdTheme = getMarkdownTheme();
    const record = r >= 0;

    maybeGc();
    let runSumMs = 0;
    let chunkCount = 0;

    const recordChunk = (kind, elapsedMs) => {
      if (!record) return;
      samples.push(elapsedMs);
      runSumMs += elapsedMs;
      chunkCount++;
      kindTotals[kind] += elapsedMs;
    };

    // (a) Partition all 224 ANSI lines into 60 non-overlapping updates in both views.
    const bashDef = session.resolveToolDefinition("bash");
    const bashCollapsed = new ToolExecutionComponent(
      "bash", "stream-bash-c", { command: "pnpm run check" },
      { showImages: false, outputPad: 1 }, bashDef, session.tui, BENCH_CWD,
    );
    const bashExpanded = new ToolExecutionComponent(
      "bash", "stream-bash-e", { command: "pnpm run check --verbose" },
      { showImages: false, outputPad: 1 }, bashDef, session.tui, BENCH_CWD,
    );
    bashCollapsed.setArgsComplete();
    bashCollapsed.markExecutionStarted();
    bashExpanded.setExpanded(true);
    bashExpanded.setArgsComplete();
    bashExpanded.markExecutionStarted();

    let bashAcc = "";
    const size = fixtures.bashAnsiLines.length / 60;
    for (let c = 0; c < 60; c++) {
      const slice = fixtures.bashAnsiLines.slice(Math.floor(c * size), Math.floor((c + 1) * size)).join("\n");
      bashAcc = bashAcc ? `${bashAcc}\n${slice}` : slice;
      clock.advance(40);
      const t0 = nowNs();
      const partial = { content: [{ type: "text", text: bashAcc }], isError: false };
      bashCollapsed.updateResult(partial, c < 59);
      bashExpanded.updateResult(partial, c < 59);
      const l1 = bashCollapsed.render(120).length;
      const l2 = bashExpanded.render(120).length;
      const l3 = session.working.render(120).length;
      const l4 = session.footer.render(120).length;
      if (l1 + l2 + l3 + l4 === 0) throw new Error("Empty bash stream frame");
      recordChunk("bash", nsToMs(nowNs() - t0));
    }

    // (b) 30 progressive write/edit streaming chunks
    const writeDef = session.resolveToolDefinition("write");
    const editDef = session.resolveToolDefinition("edit");
    const writeComp = new ToolExecutionComponent(
      "write", "stream-write-1", { path: "src/streaming-output.ts", content: "" },
      { showImages: false, outputPad: 1 }, writeDef, session.tui, BENCH_CWD,
    );
    writeComp.setExpanded(true);
    const editComp = new ToolExecutionComponent(
      "edit", "stream-edit-1", { path: "src/streaming-edit.ts", oldText: "const a = 0;", newText: "" },
      { showImages: false, outputPad: 1 }, editDef, session.tui, BENCH_CWD,
    );
    editComp.setExpanded(true);
    editComp.setArgsComplete();
    editComp.markExecutionStarted();

    let writeAcc = "";
    const baseOld = Array.from({ length: 40 }, (_, i) => `export const line${i} = ${i};`).join("\n") + "\n";
    let editLines = baseOld.split("\n");
    for (let c = 0; c < 30; c++) {
      writeAcc += `export function chunk${c}(w: number): string { return \`chunk-${c}-\${w}\`; }\n`;
      editLines[c] = `export const line${c} = ${c * 10 + 1}; // streamed update ${c}`;
      const diff = generateDiffString(baseOld, editLines.join("\n"));
      clock.advance(40);
      const t0 = nowNs();
      writeComp.updateArgs({ path: "src/streaming-output.ts", content: writeAcc });
      editComp.updateResult({
        content: [{ type: "text", text: "Updating..." }],
        details: { diff: diff.diff, firstChangedLine: diff.firstChangedLine },
        isError: false,
      }, c < 29);
      const l1 = writeComp.render(120).length;
      const l2 = editComp.render(120).length;
      if (l1 + l2 === 0) throw new Error("Empty write/edit stream frame");
      recordChunk("edit_write", nsToMs(nowNs() - t0));
    }

    // (c) 20 progressive codemode nested child tool stream updates
    const cmId = "stream-codemode-1";
    const cmCode = "for (const file of files) { await tools.read({ path: file }); }";
    session.emitEvent("tool_execution_start", {
      type: "tool_execution_start", toolCallId: cmId, toolName: "codemode", args: { code: cmCode },
    }, session.ctx);
    const cmComp = new ToolExecutionComponent(
      "codemode", cmId, { code: cmCode },
      { showImages: false, outputPad: 1 }, session.resolveToolDefinition("codemode"), session.tui, BENCH_CWD,
    );
    cmComp.setExpanded(true);
    cmComp.setArgsComplete();
    cmComp.markExecutionStarted();

    for (let c = 0; c < 20; c++) {
      const childId = `${cmId}/${c}`;
      const childKind = ["read", "grep", "bash", "mcp__docs__query"][c % 4];
      const childArgs = childKind === "read"
        ? { path: `shared/ui/mod-${c}.ts` }
        : childKind === "grep"
          ? { pattern: "fitToWidth", path: "shared/ui" }
          : childKind === "bash"
            ? { command: `pnpm test --run chunk-${c}` }
            : { q: `streaming-query-${c}` };
      const childText = childKind === "read"
        ? fixtures.readTsBody
        : childKind === "grep"
          ? fixtures.grepLines
          : childKind === "bash"
            ? fixtures.bashAnsiLines.slice(0, 32).join("\n")
            : fixtures.mcpDocsJson;
      clock.advance(40);
      const t0 = nowNs();
      session.emitEvent("tool_execution_start", {
        type: "tool_execution_start", toolCallId: childId, parentToolCallId: cmId, toolName: childKind, args: childArgs,
      }, session.ctx);
      session.emitEvent("tool_execution_end", {
        type: "tool_execution_end", toolCallId: childId, parentToolCallId: cmId, toolName: childKind,
        result: { content: [{ type: "text", text: childText }], isError: false }, isError: false,
      }, session.ctx);
      cmComp.updateResult({ content: [{ type: "text", text: JSON.stringify({ completed: c + 1 }) }], isError: false }, c < 19);
      const lines = cmComp.render(120).length;
      if (lines === 0) throw new Error("Empty codemode stream frame");
      recordChunk("codemode", nsToMs(nowNs() - t0));
    }

    // (d) 30 progressive assistant markdown + thinking deltas
    const asstComp = new AssistantMessageComponent(
      undefined, false, mdTheme, session.hiddenThinkingLabel, 1, session.markdownTransformers,
    );
    const message = { ...state.liveMsg, content: [], timestamp: 1_700_000_010_000 };
    session.emitEvent("message_start", { message }, session.ctx);
    for (let c = 0; c < 30; c++) {
      clock.advance(40);
      const thinking = c < 10;
      const delta = thinking ? `Step ${c}: verifying cache key stability across widths. ` :
        `- Point ${c}: keeping \`visibleWidth(line) <= width\` with zero ANSI leaks.\n`;
      const t0 = nowNs();
      if (thinking) {
        const block = message.content[0] ??= { type: "thinking", thinking: "" };
        block.thinking += delta;
        session.emitEvent("message_update", {
          message, assistantMessageEvent: { type: "thinking_delta", delta, contentIndex: 0, partial: message },
        }, session.ctx);
      } else {
        emitTextDelta(session, message, delta);
      }
      asstComp.updateContent(message, c < 29);
      const l1 = asstComp.render(120).length;
      const l2 = session.working.render(120).length;
      const l3 = session.footer.render(120).length;
      if (l1 + l2 + l3 === 0) throw new Error("Empty assistant stream frame");
      recordChunk("assistant", nsToMs(nowNs() - t0));
    }

    session.dispose();
    if (record) {
      measuredRuns++;
      runMeans.push(runSumMs / chunkCount);
    }
  }

  return {
    unit: "ms/chunk (140 chunks)",
    chunksPerRun: 140,
    stats: summarizeSamples(samples, runMeans),
    breakdownMs: {
      bash: +(kindTotals.bash / Math.max(1, measuredRuns)).toFixed(3),
      edit_write: +(kindTotals.edit_write / Math.max(1, measuredRuns)).toFixed(3),
      codemode: +(kindTotals.codemode / Math.max(1, measuredRuns)).toFixed(3),
      assistant: +(kindTotals.assistant / Math.max(1, measuredRuns)).toFixed(3),
    },
  };
}

function benchmarkTypingBurst(extensionFn, spec, themes, themeModule, fixtures, clock, runs, warmup, breakdown) {
  const samples = [];
  const runMeans = [];
  const breakdownNs = { input: 0n, editor: 0n, footer: 0n, header: 0n, working: 0n };
  let totalKeys = 0;

  for (let r = -warmup; r < runs; r++) {
    clock.reset(3000);
    const session = createThemeSession(extensionFn, spec, themes, themeModule);
    populateRealisticSession(session, fixtures);
    session.editor.setText("");
    session.editor.render(120);
    session.footer.render(120);
    session.header.render(120);
    session.working.render(120);

    maybeGc();
    const record = r >= 0;
    let runSumMs = 0;

    for (let k = 0; k < fixtures.keystrokes200.length; k++) {
      const ch = fixtures.keystrokes200[k];
      if (k % 4 === 0) clock.advance(40);
      const t0 = nowNs();

      const i0 = record && breakdown ? nowNs() : 0n;
      session.editor.handleInput(ch);
      if (record && breakdown) breakdownNs.input += nowNs() - i0;

      const e0 = record && breakdown ? nowNs() : 0n;
      const eLines = session.editor.render(120);
      if (record && breakdown) breakdownNs.editor += nowNs() - e0;

      const f0 = record && breakdown ? nowNs() : 0n;
      const fLines = session.footer.render(120);
      if (record && breakdown) breakdownNs.footer += nowNs() - f0;

      const h0 = record && breakdown ? nowNs() : 0n;
      const hLines = session.header.render(120);
      if (record && breakdown) breakdownNs.header += nowNs() - h0;

      const w0 = record && breakdown ? nowNs() : 0n;
      const wLines = session.working.render(120);
      if (record && breakdown) breakdownNs.working += nowNs() - w0;

      const keyMs = nsToMs(nowNs() - t0);
      if (eLines.length + fLines.length + hLines.length + wLines.length === 0) {
        throw new Error("Empty typing frame");
      }
      if (record) {
        samples.push(keyMs);
        runSumMs += keyMs;
        totalKeys++;
      }
    }

    session.dispose();
    if (record) {
      runMeans.push(runSumMs / fixtures.keystrokes200.length);
    }
  }

  return {
    unit: "ms/keystroke (200 keys)",
    keystrokesPerRun: fixtures.keystrokes200.length,
    stats: summarizeSamples(samples, runMeans),
    breakdownMs: Object.fromEntries(
      Object.entries(breakdownNs).map(([k, v]) => [k, +(nsToMs(v) / Math.max(1, totalKeys)).toFixed(4)]),
    ),
  };
}

function benchmarkThemeSwitch(extensionFn, spec, themes, themeModule, fixtures, clock, runs, warmup, breakdown) {
  const SWITCHES = 6;
  const samples = [];
  const runMeans = [];
  const categoryNs = new Map();
  let totalSwitches = 0;


  for (let r = -warmup; r < runs; r++) {
    clock.reset(4000);
    const session = createThemeSession(extensionFn, spec, themes, themeModule);
    const state = populateRealisticSession(session, fixtures);
    const entries = components(session, state);
    renderComponents(entries, 120);

    maybeGc();
    const record = r >= 0;
    let runSumMs = 0;

    for (let s = 0; s < SWITCHES; s++) {
      const nextTheme = s % 2 === 0 ? themes.light : themes.dark;
      const t0 = nowNs();
      session.switchTheme(nextTheme);
      state.invalidateAll();
      renderComponents(entries, 120, record && breakdown ? categoryNs : undefined);
      const swMs = nsToMs(nowNs() - t0);
      if (record) {
        samples.push(swMs);
        runSumMs += swMs;
        totalSwitches++;
      }
    }

    session.dispose();
    if (record) {
      runMeans.push(runSumMs / SWITCHES);
    }
  }

  const breakdownMs = {};
  for (const [cat, ns] of [...categoryNs.entries()].sort((a, b) => Number(b[1] - a[1]))) {
    breakdownMs[cat] = +(nsToMs(ns) / Math.max(1, totalSwitches)).toFixed(3);
  }

  return {
    unit: "ms/palette switch",
    switchesPerRun: SWITCHES,
    stats: summarizeSamples(samples, runMeans),
    breakdownMs,
  };
}

/**
 * Capture byte-exact rendered output matrix across ALL 3 themes, dark & light,
 * widths 80/100/120, NO_COLOR=0 and NO_COLOR=1, and all UI/tool/streaming scenarios.
 */
function captureSnapshotMatrix(loadedExtensions, themeModule, fixtures, clock) {
  const widths = [80, 100, 120];
  const appearances = ["dark", "light"];
  const noColorModes = [false, true];
  const themeDigests = {};
  const cases = {};
  let totalCases = 0;
  let totalLines = 0;

  for (const entry of loadedExtensions) {
    const { spec, extensionFn, themes } = entry;
    const themeCaseHashes = [];

    for (const noColor of noColorModes) {
      withColorMode(noColor, () => {
        for (const appearance of appearances) {
          clock.reset(0);
          const session = createThemeSession(extensionFn, spec, themes, themeModule);
          const state = populateRealisticSession(session, fixtures);
          const targetTheme = appearance === "light" ? themes.light : themes.dark;
          session.switchTheme(targetTheme);
          state.invalidateAll();

          // Select representative transcript items covering every tool & state
          const findItem = (predicate) => state.transcript.find(predicate);
          const selectedTranscript = [
            ["msg.user.plain", state.transcript[0]],
            ["msg.assistant.code_table", state.transcript[1]],
            ["msg.user.markdown", state.transcript[6]],
            ["msg.user.cjk", state.transcript[8]],
            ["tool.read.group_expanded", findItem((t) => t.category === "read" && t.id === "read-1")],
            ["tool.read.group_slice", findItem((t) => t.category === "read" && t.id === "read-2")],
            ["tool.read.group_truncated", findItem((t) => t.category === "read" && t.id === "read-3")],
            ["tool.read.group_error", findItem((t) => t.category === "read" && t.id === "read-4")],
            ["tool.read.single_expanded", findItem((t) => t.category === "read" && t.id === "read-8")],
            ["tool.read.single_collapsed", findItem((t) => t.category === "read" && t.id === "read-9")],
            ["tool.edit.ts_expanded", findItem((t) => t.category === "edit" && t.id === "edit-11")],
            ["tool.edit.py_collapsed", findItem((t) => t.category === "edit" && t.id === "edit-12")],
            ["tool.edit.py_expanded", findItem((t) => t.category === "edit" && t.id === "edit-14")],
            ["tool.write.added_expanded", findItem((t) => t.category === "write" && t.id === "write-21")],
            ["tool.write.edited_expanded", findItem((t) => t.category === "write" && t.id === "write-22")],
            ["tool.write.edited_collapsed", findItem((t) => t.category === "write" && t.id === "write-24")],
            ["tool.bash.group_expanded", findItem((t) => t.category === "bash" && t.id === "bash-27")],
            ["tool.bash.ansi220_expanded", findItem((t) => t.category === "bash" && t.id === "bash-31")],
            ["tool.bash.ansi220_collapsed", findItem((t) => t.category === "bash" && t.id === "bash-32")],
            ["tool.bash.error_expanded", findItem((t) => t.category === "bash" && t.id === "bash-34")],
            ["tool.discovery.grep_expanded", findItem((t) => t.category === "discovery" && t.id === "grep-41")],
            ["tool.discovery.find_collapsed", findItem((t) => t.category === "discovery" && t.id === "find-42")],
            ["tool.discovery.ls_collapsed", findItem((t) => t.category === "discovery" && t.id === "ls-43")],
            ["tool.discovery.find_expanded", findItem((t) => t.category === "discovery" && t.id === "find-45")],
            ["tool.remote.mcp_json_expanded", findItem((t) => t.category === "remote" && t.id === "mcp-53")],
            ["tool.remote.mcp_docs_collapsed", findItem((t) => t.category === "remote" && t.id === "mcp-54")],
            ["tool.remote.tool_search", findItem((t) => t.category === "remote" && t.id === "mcp-55")],
            ["tool.remote.list_resources", findItem((t) => t.category === "remote" && t.id === "mcp-56")],
            ["tool.remote.mcp_error", findItem((t) => t.category === "remote" && t.id === "mcp-57")],
            ["tool.codemode.expanded", findItem((t) => t.category === "codemode" && t.id === "codemode-65")],
            ["tool.codemode.collapsed", findItem((t) => t.category === "codemode" && t.id === "codemode-67")],
          ];

          const recordCase = (subKey, lines) => {
            const key = `${spec.id}|${appearance}|noColor=${noColor ? 1 : 0}|${subKey}`;
            const sha256 = hashLines(lines);
            cases[key] = { sha256, lines };
            themeCaseHashes.push(`${key}=${sha256}`);
            totalCases++;
            totalLines += lines.length;
          };

          for (const width of widths) {
            clock.reset(640);
            recordCase(`w=${width}|chrome.header`, session.header.render(width));

            session.editor.setText("");
            recordCase(`w=${width}|chrome.editor.empty`, session.editor.render(width));

            session.editor.setText("Run $verify-pi-codex-ui and $refactor on shared/ui/native-tools.ts, then $review.");
            recordCase(`w=${width}|chrome.editor.mentions`, session.editor.render(width));
            recordCase(`w=${width}|chrome.footer.normal`, session.footer.render(width));

            session.editor.setText("!!git status --short");
            recordCase(`w=${width}|chrome.editor.bash`, session.editor.render(width));
            recordCase(`w=${width}|chrome.footer.bash`, session.footer.render(width));

            // Restore mentions draft before transcript/working checks
            session.editor.setText("Run $verify-pi-codex-ui and $refactor on shared/ui/native-tools.ts, then $review.");

            for (const elapsed of [0, 640, 1520]) {
              clock.reset(elapsed);
              recordCase(`w=${width}|chrome.working.t${elapsed}`, session.working.render(width));
            }

            clock.reset(1520);
            for (const [label, item] of selectedTranscript) {
              if (!item) throw new Error(`Missing snapshot item ${label} for ${spec.id}`);
              recordCase(`w=${width}|${label}`, item.component.render(width));
            }
          }

          // Streaming mid-stream & final checkpoint at width 120
          clock.reset(2000);
          const streamBash = new ToolExecutionComponent(
            "bash", "snap-stream-bash", { command: "pnpm run check" },
            { showImages: false, outputPad: 1 }, session.resolveToolDefinition("bash"), session.tui, BENCH_CWD,
          );
          streamBash.setExpanded(true);
          streamBash.setArgsComplete();
          streamBash.markExecutionStarted();
          streamBash.updateResult({ content: [{ type: "text", text: fixtures.bashAnsiLines.slice(0, 24).join("\n") }], isError: false }, true);
          recordCase("w=120|stream.bash.partial", streamBash.render(120));
          streamBash.updateResult({ content: [{ type: "text", text: fixtures.bashAnsiLines.slice(0, 60).join("\n") }], isError: false }, false);
          recordCase("w=120|stream.bash.final", streamBash.render(120));

          session.dispose();
        }
      });
    }

    themeCaseHashes.sort();
    themeDigests[spec.id] = createHash("sha256").update(themeCaseHashes.join("\n")).digest("hex");
  }

  const globalHash = createHash("sha256")
    .update(Object.entries(themeDigests).sort().map(([k, v]) => `${k}=${v}`).join("\n"))
    .digest("hex");

  return {
    version: 1,
    piVersion: VERSION,
    nodeVersion: process.version,
    totalCases,
    totalLines,
    globalSha256: globalHash,
    themeDigests,
    cases,
  };
}

function verifySnapshot(expected, actual) {
  const expectedKeys = Object.keys(expected.cases).sort();
  const actualKeys = Object.keys(actual.cases).sort();
  const diffs = [];

  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(actual.cases, key)) {
      diffs.push({ key, reason: "missing in actual snapshot" });
      continue;
    }
    const exp = expected.cases[key];
    const act = actual.cases[key];
    if (!Array.isArray(exp.lines)) {
      diffs.push({ key, reason: "expected snapshot missing lines array" });
      continue;
    }
    const recomputedExpSha = hashLines(exp.lines);
    if (recomputedExpSha !== exp.sha256) {
      diffs.push({ key, reason: `expected snapshot tampered (sha256=${exp.sha256}, linesSha256=${recomputedExpSha})` });
      continue;
    }
    const maxLen = Math.max(exp.lines.length, act.lines.length);
    let firstLineDiff = -1;
    for (let i = 0; i < maxLen; i++) {
      if (exp.lines[i] !== act.lines[i]) {
        firstLineDiff = i;
        break;
      }
    }
    if (firstLineDiff >= 0 || exp.sha256 !== act.sha256) {
      diffs.push({
        key,
        expectedSha256: exp.sha256,
        actualSha256: act.sha256,
        expectedLineCount: exp.lines.length,
        actualLineCount: act.lines.length,
        firstLineDiff,
        expectedLine: firstLineDiff >= 0 ? exp.lines[firstLineDiff] : undefined,
        actualLine: firstLineDiff >= 0 ? act.lines[firstLineDiff] : undefined,
      });
    }
  }
  for (const key of actualKeys) {
    if (!Object.prototype.hasOwnProperty.call(expected.cases, key)) {
      diffs.push({ key, reason: "unexpected extra case in actual snapshot" });
    }
  }
  if (diffs.length === 0 && expected.globalSha256 !== actual.globalSha256) {
    diffs.push({ key: "__global__", reason: `globalSha256 mismatch (expected=${expected.globalSha256}, actual=${actual.globalSha256})` });
  }
  return diffs;
}

function printSummary(report) {
  console.log(`Node ${report.nodeVersion}, Pi ${report.piVersion}, runs=${report.runs}, warmup=${report.warmup}`);
  const rows = [];
  for (const [theme, workloads] of Object.entries(report.themes)) {
    for (const [workload, { stats, unit, breakdownMs }] of Object.entries(workloads)) {
      const { meanMs, p50Ms, p95Ms, cvPct } = stats;
      rows.push({ theme, workload, unit, meanMs, p50Ms, p95Ms, cvPct });
      if (report.componentTimers && breakdownMs) console.log(theme, workload, breakdownMs);
    }
  }
  console.table(rows);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const selectedSpecs = THEME_SPECS.filter((s) => opts.themes.includes(s.id));
  if (!selectedSpecs.length || selectedSpecs.length !== opts.themes.length) {
    throw new Error(`Invalid or duplicate theme selection: ${opts.themes.join(", ")}`);
  }

  // Install virtual clock BEFORE importing built extension modules so module-level
  // PROCESS_START_MS (e.g. codex-palette.ts) binds deterministically to BASE_EPOCH_MS.
  const clock = new VirtualClock();
  clock.install();

  try {
    process.env.HOME = BENCH_HOME;
    const themeModule = await initHostRuntime();
    const fixtures = buildFixtureBank();

    const loadedExtensions = [];
    for (const spec of selectedSpecs) {
      const mod = await import(pathToFileURL(spec.distPath).href);
      if (typeof mod.default !== "function") {
        throw new Error(`Built extension missing default export: ${spec.distPath}`);
      }
      const themes = loadThemeBundle(themeModule, spec);
      loadedExtensions.push({ spec, extensionFn: mod.default, themes });
    }

    if (!opts.skipBench) {
      const report = {
        timestamp: new Date(clock._origDateNow()).toISOString(),
        nodeVersion: process.version,
        piVersion: VERSION,
        componentTimers: opts.breakdown,
        gcExposed: typeof globalThis.gc === "function",
        runs: opts.runs,
        warmup: opts.warmup,
        themes: {},
      };

      for (const { spec, extensionFn, themes } of loadedExtensions) {
        const themeResults = {};
        for (const wl of opts.workloads) {
          if (wl === "cold_startup") {
            themeResults[wl] = await benchmarkColdStartup(spec, themes, themeModule, clock, opts.runs, opts.warmup);
          } else if (wl === "cold_render_and_resize") {
            themeResults[wl] = await benchmarkColdRenderAndResize(spec, themes, themeModule, fixtures, clock, opts.runs, opts.warmup, opts.breakdown);
          } else if (wl === "steady_frame_render") {
            themeResults[wl] = benchmarkSteadyFrameRender(extensionFn, spec, themes, themeModule, fixtures, clock, opts.runs, opts.warmup, opts.breakdown);
          } else if (wl === "streaming_burst") {
            themeResults[wl] = benchmarkStreamingBurst(extensionFn, spec, themes, themeModule, fixtures, clock, opts.runs, opts.warmup);
          } else if (wl === "typing_burst") {
            themeResults[wl] = benchmarkTypingBurst(extensionFn, spec, themes, themeModule, fixtures, clock, opts.runs, opts.warmup, opts.breakdown);
          } else if (wl === "theme_switch") {
            themeResults[wl] = benchmarkThemeSwitch(extensionFn, spec, themes, themeModule, fixtures, clock, opts.runs, opts.warmup, opts.breakdown);
          } else {
            throw new Error(`Unknown workload: ${wl}`);
          }
        }
        report.themes[spec.id] = themeResults;
      }
      printSummary(report);

      if (opts.jsonPath) {
        writeFileSync(opts.jsonPath, JSON.stringify(report, null, 2));
        console.log(`\nSaved benchmark report JSON -> ${opts.jsonPath}`);
      }
    }

    if (opts.snapshotPath) {
      const snap = captureSnapshotMatrix(loadedExtensions, themeModule, fixtures, clock);
      writeFileSync(opts.snapshotPath, JSON.stringify(snap, null, 2));
      console.log(`\nCaptured byte-exact render snapshot -> ${opts.snapshotPath}`);
      console.log(`  Cases: ${snap.totalCases}, Lines: ${snap.totalLines}, Global SHA-256: ${snap.globalSha256}`);
      for (const [id, digest] of Object.entries(snap.themeDigests)) {
        console.log(`  ${id.padEnd(16)} SHA-256: ${digest}`);
      }
    }

    if (opts.verifySnapshotPath) {
      const expected = JSON.parse(readFileSync(opts.verifySnapshotPath, "utf8"));
      const actual = captureSnapshotMatrix(loadedExtensions, themeModule, fixtures, clock);
      const diffs = verifySnapshot(expected, actual);
      if (diffs.length === 0) {
        console.log(`\nByte-exact snapshot verification PASSED (0 diffs across ${actual.totalCases} cases, ${actual.totalLines} lines).`);
        console.log(`  Global SHA-256: ${actual.globalSha256}`);
      } else {
        console.error(`\nByte-exact snapshot verification FAILED (${diffs.length} mismatched cases out of ${actual.totalCases}):`);
        for (const d of diffs.slice(0, 10)) {
          console.error(`  MISMATCH ${d.key}`);
          if (d.reason) {
            console.error(`    reason: ${d.reason}`);
          } else {
            console.error(`    lines: expected=${d.expectedLineCount}, actual=${d.actualLineCount}, firstDiffLine=${d.firstLineDiff}`);
            console.error(`    expected: ${JSON.stringify(d.expectedLine)}`);
            console.error(`    actual:   ${JSON.stringify(d.actualLine)}`);
          }
        }
        process.exitCode = 1;
      }
    }
  } finally {
    clock.uninstall();
  }
}

await main();
