#!/usr/bin/env node
/**
 * Standalone fresh-process end-to-end benchmark for the three Pi UI theme plugins.
 *
 * Unlike in-process component micro-timing, every run spawns an independent child OS process
 * with an isolated environment (no inherited NO_COLOR / FORCE_COLOR, no preloaded Pi host,
 * no preloaded highlight grammars, no warmed module-level caches).
 *
 * Workloads per theme:
 *   1. cli_cold_rpc_boot: Real Pi 1.9.1 CLI (`cli.js --mode rpc --no-session --no-extensions -e <dist>`)
 *      from spawn until the first `get_state` RPC response arrives (waits for clean child exit before next run).
 *   2. fresh_process_e2e: Fresh Node child process running `scripts/bench-themes.mjs` with `--runs 1 --warmup 0`
 *      (importing Pi 1.9.1 and built `dist/index.js` cold with zero warmed caches) across cold render & resize
 *      (120->100->80), 200 steady frames, 140 streaming chunks, 200 typing keystrokes, and dark<->light switches.
 */
import { spawn } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { inspectPiHost } from "./pi-host.mjs";
import { createTestEnvironment } from "../test-support/environment.mjs";

const THEMES = [
  { id: "codex-ui", distPath: resolve("extensions/codex-ui/dist/index.js") },
  { id: "claude-code-ui", distPath: resolve("extensions/claude-code-ui/dist/index.js") },
  { id: "antigravity-ui", distPath: resolve("extensions/antigravity-ui/dist/index.js") },
];

function parseArgs(argv) {
  const opts = {
    themes: THEMES.map((t) => t.id),
    runs: 5,
    warmup: 1,
    jsonPath: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--themes") {
      opts.themes = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg === "--runs") {
      opts.runs = Math.max(1, Number.parseInt(argv[++i], 10));
    } else if (arg === "--warmup") {
      opts.warmup = Math.max(0, Number.parseInt(argv[++i], 10));
    } else if (arg === "--json") {
      opts.jsonPath = resolve(argv[++i]);
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/bench-cli-e2e.mjs [--themes csv] [--runs 5] [--warmup 1] [--json path]");
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  const p50 = sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.5 * sorted.length) - 1))];
  const p95 = sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1))];
  const variance = sorted.length > 1
    ? sorted.reduce((a, v) => a + (v - mean) ** 2, 0) / sorted.length
    : 0;
  const cvPct = mean > 0 ? (Math.sqrt(variance) / mean) * 100 : 0;
  return {
    meanMs: +mean.toFixed(2),
    p50Ms: +p50.toFixed(2),
    p95Ms: +p95.toFixed(2),
    minMs: +sorted[0].toFixed(2),
    maxMs: +sorted[sorted.length - 1].toFixed(2),
    cvPct: +cvPct.toFixed(2),
    samples: sorted.map((v) => +v.toFixed(2)),
  };
}

function runPiRpcColdBoot(hostCli, distPath, env, cwd) {
  return new Promise((resolvePromise, reject) => {
    const t0 = process.hrtime.bigint();
    const useProcessGroup = process.platform !== "win32";
    const child = spawn(process.execPath, [
      hostCli,
      "--mode", "rpc",
      "--no-session",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "-e", distPath,
    ], {
      cwd,
      env,
      detached: useProcessGroup,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const signalChild = (sig) => {
      if (useProcessGroup && typeof child.pid === "number") {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fall back to direct child kill if group already exited.
        }
      }
      try { child.kill(sig); } catch {}
    };

    let stdout = "";
    let stderr = "";
    let settled = false;
    let bootElapsedMs = null;
    let killTimer = null;
    let shutdownError = null;

    const finalize = (err, elapsedMs) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer !== null) clearTimeout(killTimer);
      if (err) reject(err);
      else resolvePromise(elapsedMs);
    };

    const stopAndWait = (err) => {
      clearTimeout(timer);
      if (err && shutdownError === null) shutdownError = err;
      try { child.stdin.end(); } catch {}
      signalChild("SIGTERM");
      if (killTimer === null) {
        killTimer = setTimeout(() => {
          if (shutdownError === null) {
            shutdownError = new Error(`Pi CLI did not exit cleanly after SIGTERM for ${distPath}; sent SIGKILL`);
          }
          signalChild("SIGKILL");
        }, 5_000);
      }
    };

    const timer = setTimeout(() => {
      stopAndWait(new Error(`RPC cold boot timed out for ${distPath}. stderr=${stderr}`));
    }, 30_000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (bootElapsedMs !== null) return;
      stdout += chunk;
      for (const line of stdout.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (msg.type === "response" && msg.command === "get_state") {
            bootElapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
            clearTimeout(timer);
            stopAndWait(null);
            return;
          }
        } catch {
          // Wait for complete JSON line
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (err) => finalize(err));
    child.on("close", (code) => {
      if (shutdownError !== null) {
        finalize(shutdownError);
      } else if (bootElapsedMs !== null) {
        finalize(null, bootElapsedMs);
      } else if (!settled) {
        finalize(new Error(`Pi CLI exited early (code=${code}) before get_state response. stderr=${stderr}`));
      }
    });

    child.stdin.write(`${JSON.stringify({ id: "boot-1", type: "get_state" })}\n`);
  });
}

function runFreshProcessBench(themeId, env, cwd) {
  return new Promise((resolvePromise, reject) => {
    const tmpJson = join(cwd, `fresh-${themeId}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    const t0 = process.hrtime.bigint();
    const child = spawn(process.execPath, [
      "--expose-gc",
      resolve("scripts/bench-themes.mjs"),
      "--themes", themeId,
      "--workloads", "cold_render_and_resize,steady_frame_render,streaming_burst,typing_burst,theme_switch",
      "--runs", "1",
      "--warmup", "0",
      "--no-breakdown",
      "--json", tmpJson,
    ], {
      cwd: process.cwd(),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", reject);
    child.on("exit", async (code) => {
      const totalWallMs = Number(process.hrtime.bigint() - t0) / 1e6;
      if (code !== 0) {
        reject(new Error(`Fresh process bench failed for ${themeId} (code=${code}): ${stderr}`));
        return;
      }
      try {
        const { readFileSync } = await import("node:fs");
        const report = JSON.parse(readFileSync(tmpJson, "utf8"));
        rmSync(tmpJson, { force: true });
        resolvePromise({
          totalWallMs: +totalWallMs.toFixed(2),
          workloads: report.themes[themeId],
        });
      } catch (err) {
        reject(err);
      }
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const host = inspectPiHost();
  const selected = THEMES.filter((t) => opts.themes.includes(t.id));
  if (selected.length === 0) throw new Error(`No matching themes in: ${opts.themes.join(",")}`);

  const results = {
    nodeVersion: process.version,
    piVersion: host.versions["pi-coding-agent"],
    runs: opts.runs,
    warmup: opts.warmup,
    themes: {},
  };

  for (const theme of selected) {
    const { directory, env } = createTestEnvironment(`bench-cli-${theme.id}`);
    try {
      const rpcSamples = [];
      const wallSamples = [];
      const phaseSamples = {
        cold_render_and_resize: [],
        steady_frame_render: [],
        streaming_burst: [],
        typing_burst: [],
        theme_switch: [],
      };

      for (let r = -opts.warmup; r < opts.runs; r++) {
        const rpcMs = await runPiRpcColdBoot(host.cli, theme.distPath, env, directory);
        const fresh = await runFreshProcessBench(theme.id, env, directory);
        if (r >= 0) {
          rpcSamples.push(rpcMs);
          wallSamples.push(fresh.totalWallMs);
          for (const key of Object.keys(phaseSamples)) {
            phaseSamples[key].push(fresh.workloads[key].stats.meanMs);
          }
        }
      }

      results.themes[theme.id] = {
        cli_cold_rpc_boot: summarize(rpcSamples),
        fresh_process_total_wall: summarize(wallSamples),
        fresh_process_phases: Object.fromEntries(
          Object.entries(phaseSamples).map(([k, vals]) => [k, summarize(vals)]),
        ),
      };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  console.log(`\nStandalone Fresh-Process Pi CLI End-to-End Benchmark (Node ${results.nodeVersion}, Pi ${results.piVersion}, runs=${opts.runs}, warmup=${opts.warmup})`);
  console.log("=".repeat(110));
  for (const theme of selected) {
    const t = results.themes[theme.id];
    console.log(`\n[${theme.id}]`);
    console.log(`  cli_cold_rpc_boot (real Pi CLI):    mean=${t.cli_cold_rpc_boot.meanMs}ms  p50=${t.cli_cold_rpc_boot.p50Ms}ms  p95=${t.cli_cold_rpc_boot.p95Ms}ms  CV=${t.cli_cold_rpc_boot.cvPct}%`);
    console.log(`  fresh_process_total_wall (no warm): mean=${t.fresh_process_total_wall.meanMs}ms  p50=${t.fresh_process_total_wall.p50Ms}ms  p95=${t.fresh_process_total_wall.p95Ms}ms  CV=${t.fresh_process_total_wall.cvPct}%`);
    for (const [k, s] of Object.entries(t.fresh_process_phases)) {
      console.log(`    ${k.padEnd(26)} mean=${s.meanMs}ms  p50=${s.p50Ms}ms  CV=${s.cvPct}%`);
    }
  }

  if (opts.jsonPath) {
    writeFileSync(opts.jsonPath, JSON.stringify(results, null, 2));
    console.log(`\nSaved CLI E2E report JSON -> ${opts.jsonPath}`);
  }
}

await main();
