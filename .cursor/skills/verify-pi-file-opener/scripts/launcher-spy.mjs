/** Preload before Pi and its extensions. Never run launchers, editors or clipboard writers. */
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Server, Socket } from "node:net";
import { basename } from "node:path";
import { PassThrough } from "node:stream";

const log = process.env.FILE_OPENER_SPY;
if (!log || !process.execArgv.includes("--no-addons")) {
  throw new Error("The launcher spy requires FILE_OPENER_SPY and --no-addons");
}

function record(type, fields = {}) {
  const line = JSON.stringify({ type, pid: process.pid, at: Date.now(), ...fields }) + "\n";
  if (log === "-") process.stdout.write(line);
  else appendFileSync(log, line);
}

function blocked(operation) {
  record("blocked", { operation });
  throw new Error(`Disabled by the offline launcher spy: ${operation}`);
}

Socket.prototype.connect = () => blocked("connect");
Server.prototype.listen = () => blocked("listen");

// Catch internal spawn paths (exec, execFile and fork) as well as synchronous alternatives.
childProcess.ChildProcess.prototype.spawn = function (options) {
  return blocked(`internal spawn: ${options.file}`);
};
const runProbe = childProcess.spawnSync;
childProcess.spawnSync = (exe, args) => {
  if (["fd", "fdfind", "rg"].includes(exe) && args?.length === 1 && args[0] === "--version") {
    return runProbe(exe, args, { stdio: "pipe", shell: false });
  }
  return blocked(`spawnSync: ${exe}`);
};
for (const name of ["execSync", "execFileSync"]) {
  childProcess[name] = (exe) => blocked(`${name}: ${exe}`);
}

childProcess.spawn = (exe, args, options) => {
  if (!Array.isArray(args)) {
    options = args;
    args = [];
  }
  const name = basename(exe);
  record("spawn", { exe, args, cwd: options?.cwd, detached: options?.detached, shell: options?.shell });
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdin.resume();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.unref = () => {};
  child.kill = () => true;
  process.nextTick(() => {
    if (name === "missing-editor") {
      child.emit("error", Object.assign(new Error("Simulated missing editor"), { code: "ENOENT" }));
    } else {
      child.emit("spawn");
    }
    child.stdout.end();
    child.stderr.end();
    const status = name === "failing-editor" ? 17 : name === "missing-editor" ? -1 : 0;
    if (name !== "missing-editor") child.emit("exit", status, null);
    child.emit("close", status, null);
  });
  return child;
};

syncBuiltinESMExports();
record("ready");
