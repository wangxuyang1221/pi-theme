import { chmodSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compileSettings } from "../src/config.js";
import { activatePlan, systemInvocation } from "../src/launch.js";
import type { Invocation, Scope } from "../src/model.js";
import { createOpenPlan } from "../src/plans.js";
import { defaultPathExt, inspectTarget } from "../src/targets.js";

describe("file-opener launch revalidation", () => {
  let dir: string;
  let scope: Scope;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-file-opener-launch-"));
    scope = { cwd: dir, home: dir, platform: process.platform, pathExt: defaultPathExt(process.platform) };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("constructs shell-free system invocations for darwin, linux, and win32", () => {
    const mac = systemInvocation("cursor://file/repo/a.ts:10", "darwin");
    expect(mac.ok).toBe(true);
    if (mac.ok) {
      expect(mac.value.argv).toEqual(["cursor://file/repo/a.ts:10"]);
    }

    const linux = systemInvocation("file:///repo/a.ts", "linux");
    expect(linux.ok).toBe(true);
    if (linux.ok) {
      expect(linux.value.argv).toEqual(["file:///repo/a.ts"]);
    }

    const win = systemInvocation("vscode://file/C:/repo/a.ts:10", "win32", { SystemRoot: "C:\\Windows" });
    expect(win).toEqual({
      ok: true,
      value: {
        exe: "C:\\Windows\\System32\\rundll32.exe",
        argv: ["url.dll,FileProtocolHandler", "vscode://file/C:/repo/a.ts:10"],
        cwd: "C:\\Windows\\System32",
      },
    });
  });

  it("allows metadata-only changes but rejects same-size edits after selection", async () => {
    const file = join(dir, "notes.md");
    writeFileSync(file, "One\n");
    // Pin the original mtime so the rewrite is detectable even on coarse filesystems.
    utimesSync(file, 1_600_000_000, 1_600_000_000);
    const settings = compileSettings({ version: 1 }, "/cfg.json", 1, false);
    const info = await inspectTarget(file, scope);
    if (!info.ok) throw new Error(info.reason);
    const plan = createOpenPlan({ origin: "plain", raw: "notes.md", path: "notes.md" }, info.value, settings, scope.platform);
    if (!plan.ok) throw new Error(plan.reason);

    const calls: Invocation[] = [];
    const activate = () => activatePlan(plan.value, {
      scope,
      settings,
      signal: new AbortController().signal,
      current: () => true,
      run: async (call) => {
        calls.push(call);
        return { ok: true, value: undefined };
      },
    });

    // Like a last-used xattr update, a non-executable mode change preserves mtime.
    chmodSync(file, 0o600);
    expect(await activate()).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);

    writeFileSync(file, "Two\n");
    expect(await activate()).toMatchObject({ ok: false, reason: "changed" });
    expect(calls).toHaveLength(1);
  });

  it("launches once when file identity and settings match, and blocks when file is deleted, changed, or made executable", async () => {
    const file = join(dir, "main.ts");
    writeFileSync(file, "export const v = 1;\n", "utf8");
    const settings = compileSettings({ version: 1 }, "/cfg.json", 1, false);

    const info = await inspectTarget(file, scope);
    expect(info.ok).toBe(true);
    if (!info.ok) return;

    const plan = createOpenPlan({ origin: "plain", raw: "main.ts", path: "main.ts" }, info.value, settings, scope.platform);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    const calls: Invocation[] = [];
    const run = async (call: Invocation) => {
      calls.push(call);
      return { ok: true as const, value: undefined };
    };

    const ac = new AbortController();
    const okRes = await activatePlan(plan.value, {
      scope,
      settings,
      signal: ac.signal,
      current: () => true,
      run,
    });
    expect(okRes.ok).toBe(true);
    expect(calls.length).toBe(1);

    // Config revision changed -> stale, 0 launches.
    const staleRev = await activatePlan(plan.value, {
      scope,
      settings: { ...settings, revision: 2 },
      signal: ac.signal,
      current: () => true,
      run,
    });
    expect(staleRev).toMatchObject({ ok: false, reason: "stale" });
    expect(calls.length).toBe(1);

    // Modify file size -> changed, 0 launches.
    writeFileSync(file, "export const v = 1234567890;\n", "utf8");
    const changedRes = await activatePlan(plan.value, {
      scope,
      settings,
      signal: ac.signal,
      current: () => true,
      run,
    });
    expect(changedRes).toMatchObject({ ok: false, reason: "changed" });
    expect(calls.length).toBe(1);

    // An execute bit must still block activation after selection.
    const info2 = await inspectTarget(file, scope);
    expect(info2.ok).toBe(true);
    if (!info2.ok) return;
    const plan2 = createOpenPlan({ origin: "plain", raw: "main.ts", path: "main.ts" }, info2.value, settings, scope.platform);
    expect(plan2.ok).toBe(true);
    if (!plan2.ok) return;

    chmodSync(file, 0o755);
    const chmodRes = await activatePlan(plan2.value, {
      scope,
      settings,
      signal: ac.signal,
      current: () => true,
      run,
    });
    expect(chmodRes).toMatchObject({ ok: false, reason: "unsafe" });
    expect(calls.length).toBe(1);

    // Delete file -> missing, 0 launches.
    unlinkSync(file);
    const missingRes = await activatePlan(plan2.value, {
      scope,
      settings,
      signal: ac.signal,
      current: () => true,
      run,
    });
    expect(missingRes).toMatchObject({ ok: false, reason: "missing" });
    expect(calls.length).toBe(1);
  });
});
