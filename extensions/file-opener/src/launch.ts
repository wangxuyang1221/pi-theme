import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, win32 } from "node:path";
import {
  err,
  ok,
  type Activation,
  type FileId,
  type Invocation,
  type OpenPlan,
  type Result,
  type RunInvocation,
  type Scope,
  type Settings,
} from "./model.js";
import { createOpenPlan } from "./plans.js";
import { inspectTarget } from "./targets.js";

const EARLY_EXIT_WINDOW_MS = 250;

export interface ActivateActions {
  readonly scope: Scope;
  readonly settings: Settings;
  readonly signal: AbortSignal;
  readonly current: () => boolean;
  readonly run?: RunInvocation;
  readonly inspect?: typeof inspectTarget;
}

function sameFileId(a: FileId, b: FileId): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs && a.size === b.size;
}

function sameActivation(a: Activation, b: Activation): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "uri" && b.kind === "uri") return a.url === b.url;
  if (a.kind === "exec" && b.kind === "exec") {
    return a.exe === b.exe && a.argv.length === b.argv.length && a.argv.every((v, idx) => v === b.argv[idx]);
  }
  return false;
}

/**
 * Build the platform OS URL-opener invocation without ever invoking a shell.
 */
export function systemInvocation(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Result<Invocation> {
  if (!url || /[\x00-\x1f\x7f-\x9f]/.test(url)) {
    return err("unsafe", "Invalid URL for OS launcher");
  }
  if (platform === "darwin") {
    const exe = existsSync("/usr/bin/open") ? "/usr/bin/open" : "open";
    return ok({ exe, argv: [url], cwd: "/" });
  }
  if (platform === "win32") {
    const systemRoot = env.SystemRoot || env.WINDIR || "C:\\Windows";
    const exe = win32.join(systemRoot, "System32", "rundll32.exe");
    return ok({ exe, argv: ["url.dll,FileProtocolHandler", url], cwd: win32.dirname(exe) });
  }
  const exe = existsSync("/usr/bin/xdg-open") ? "/usr/bin/xdg-open" : "xdg-open";
  return ok({ exe, argv: [url], cwd: "/" });
}

export function invocationForAction(
  action: Activation,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Result<Invocation> {
  if (action.kind === "uri") {
    return systemInvocation(action.url, platform, env);
  }
  const cwd = platform === "win32"
    ? (win32.isAbsolute(action.exe) ? win32.dirname(action.exe) : (env.SystemRoot || "C:\\Windows"))
    : (isAbsolute(action.exe) ? dirname(action.exe) : "/");
  return ok({ exe: action.exe, argv: action.argv, cwd });
}

/**
 * Spawn an editor or OS launcher detached with `shell: false`, reporting immediate spawn errors
 * or fast non-zero exits without holding the Pi event loop alive.
 */
export function spawnDetached(call: Invocation): Promise<Result<void>> {
  return new Promise<Result<void>>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: Result<void>): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      resolve(result);
    };

    let child;
    try {
      child = spawn(call.exe, [...call.argv], {
        shell: false,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        cwd: call.cwd,
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      finish(err("launch", `Failed to launch ${call.exe}${code ? ` (${code})` : ""}`));
      return;
    }

    child.once("error", (error: NodeJS.ErrnoException) => {
      const code = error.code;
      finish(err("launch", `Failed to launch ${call.exe}${code ? ` (${code})` : ""}`));
    });

    child.once("exit", (code, signal) => {
      if (code === 0) {
        finish(ok(undefined));
      } else {
        finish(err("launch", `${call.exe} exited with ${signal ? `signal ${signal}` : `code ${String(code)}`}`));
      }
    });

    child.once("spawn", () => {
      child.unref();
      timer = setTimeout(() => {
        finish(ok(undefined));
      }, EARLY_EXIT_WINDOW_MS);
      timer.unref?.();
    });
  });
}

/**
 * Revalidate target identity, safety classification, config revision, and session liveness before spawning.
 */
export async function activatePlan(selected: OpenPlan, actions: ActivateActions): Promise<Result<void>> {
  if (!actions.current() || actions.signal.aborted) {
    return err("stale", "Session state changed before opening");
  }
  if (selected.revision !== actions.settings.revision) {
    return err("stale", "Configuration changed; retry /open");
  }

  const probe = actions.inspect ?? inspectTarget;
  const fresh = await probe(selected.file.absolute, actions.scope, actions.signal);
  if (!fresh.ok) return fresh;

  if (!actions.current() || actions.signal.aborted) {
    return err("stale", "Session state changed before opening");
  }

  if (
    fresh.value.real !== selected.file.real
    || !sameFileId(fresh.value.id, selected.file.id)
    || fresh.value.access !== selected.file.access
  ) {
    return err("changed", "File changed on disk; retry /open");
  }

  const replanned = createOpenPlan(selected.ref, fresh.value, actions.settings, actions.scope.platform);
  if (!replanned.ok) return replanned;

  if (
    replanned.value.match.id !== selected.match.id
    || !sameActivation(replanned.value.action, selected.action)
  ) {
    return err("changed", "Matched opener changed; retry /open");
  }

  const call = invocationForAction(replanned.value.action, actions.scope.platform);
  if (!call.ok) return call;

  const runner = actions.run ?? spawnDetached;
  return runner(call.value);
}
