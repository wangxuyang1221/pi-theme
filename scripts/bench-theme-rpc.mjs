#!/usr/bin/env node
// Time from process launch through the first successful get_state reply. RPC does not draw a TUI.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { createTestEnvironment } from "../test-support/environment.mjs";
import { inspectPiHost } from "./pi-host.mjs";

const host = inspectPiHost();
const runs = 5;
const report = { nodeVersion: process.version, piVersion: host.versions["pi-coding-agent"], runs, warmup: 1, themes: {} };

async function boot(extension, cwd, env) {
  const start = process.hrtime.bigint();
  const child = spawn(process.execPath, [
    host.cli, "--mode", "rpc", "--no-session", "--no-extensions", "--no-skills",
    "--no-prompt-templates", "-e", extension,
  ], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const closed = once(child, "close");
  const output = createInterface({ input: child.stdout });
  child.stderr.pipe(process.stderr, { end: false });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 30_000);
  try {
    child.stdin.write(JSON.stringify({ id: "boot", type: "get_state" }) + "\n");
    for await (const line of output) {
      if (!line.startsWith("{")) continue;
      const reply = JSON.parse(line);
      if (reply.id !== "boot" || reply.type !== "response" || reply.command !== "get_state") continue;
      if (!reply.success) throw new Error("Pi rejected get_state");
      return Number(process.hrtime.bigint() - start) / 1e6;
    }
    throw new Error(`No get_state reply from ${extension} (PID ${child.pid})`);
  } finally {
    output.close();
    clearTimeout(timeout);
    child.stdin.end();
    const deadline = setTimeout(() => child.kill("SIGKILL"), 5_000);
    try {
      const [code, signal] = await closed;
      if (signal || code !== 0) throw new Error(`Pi failed to shut down (PID ${child.pid}, ${signal ?? code})`);
    } finally {
      clearTimeout(deadline);
    }
  }
}

for (const id of ["codex-ui", "claude-code-ui", "antigravity-ui"]) {
  const { directory, env } = createTestEnvironment(`bench-rpc-${id}`);
  try {
    const extension = resolve(`extensions/${id}/dist/index.js`);
    await boot(extension, directory, env);
    const samples = [];
    for (let i = 0; i < runs; i++) samples.push(await boot(extension, directory, env));
    const p50Ms = samples.toSorted((a, b) => a - b)[Math.floor(samples.length / 2)];
    report.themes[id] = { cli_cold_rpc_boot: { samples, p50Ms } };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
console.log(JSON.stringify(report, null, 2));
