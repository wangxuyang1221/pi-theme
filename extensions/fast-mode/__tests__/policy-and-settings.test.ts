import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "vitest";
import { withEnv } from "../../../test-support/env.js";
import {
  isActiveTier,
  parseCliServiceTier,
  parseCommandTier,
  resolvePolicy,
  stepDownTier,
  tightenCap,
} from "../src/policy.js";
import {
  DEFAULT_DESIRED_TIER,
  SETTINGS_VERSION,
  loadFastModeSettings,
  resolveSettingsPath,
  saveFastModeDesired,
} from "../src/settings.js";

describe("fast-mode policy", () => {
  test("resolves menu choices and active tier strictly from confirmed tiers and sessionCap", () => {
    // Pro 200 model supporting default + priority + ultrafast
    assert.deepEqual(
      resolvePolicy({ desired: "ultrafast", confirmedTiers: ["default", "priority", "ultrafast"] }),
      { choices: ["default", "priority", "ultrafast"], active: "ultrafast" },
    );

    // Cross-model sticky intent: desired=ultrafast on priority-only model resolves to priority
    assert.deepEqual(
      resolvePolicy({ desired: "ultrafast", confirmedTiers: ["default", "priority"] }),
      { choices: ["default", "priority"], active: "priority" },
    );

    // Non-accelerated model falls back to default without mutating caller's desired intent
    assert.deepEqual(
      resolvePolicy({ desired: "ultrafast", confirmedTiers: ["default"] }),
      { choices: ["default"], active: "default" },
    );

    // Never invents unlisted priority when catalog only confirms default + ultrafast
    assert.deepEqual(
      resolvePolicy({ desired: "priority", confirmedTiers: ["default", "ultrafast"] }),
      { choices: ["default", "ultrafast"], active: "default" },
    );
    assert.deepEqual(
      resolvePolicy({ desired: "ultrafast", confirmedTiers: ["default", "ultrafast"], sessionCap: "priority" }),
      { choices: ["default"], active: "default" },
    );

    // Monotonic sessionCap hides capped-out tiers from both choices and active
    assert.deepEqual(
      resolvePolicy({
        desired: "ultrafast",
        confirmedTiers: ["default", "priority", "ultrafast"],
        sessionCap: "priority",
      }),
      { choices: ["default", "priority"], active: "priority" },
    );
    assert.deepEqual(
      resolvePolicy({
        desired: "priority",
        confirmedTiers: ["default", "priority", "ultrafast"],
        sessionCap: "default",
      }),
      { choices: ["default"], active: "default" },
    );
  });

  test("stepDownTier descends only through confirmed choices and never invents unlisted tiers", () => {
    assert.equal(stepDownTier("ultrafast", ["default", "priority", "ultrafast"]), "priority");
    assert.equal(stepDownTier("priority", ["default", "priority", "ultrafast"]), "default");
    assert.equal(stepDownTier("ultrafast", ["default", "ultrafast"]), "default");
    assert.equal(stepDownTier("priority", ["default"]), "default");
  });

  test("tightenCap is strictly monotonic", () => {
    assert.equal(tightenCap(undefined, "priority"), "priority");
    assert.equal(tightenCap("priority", "ultrafast"), "priority");
    assert.equal(tightenCap("priority", "default"), "default");
    assert.equal(tightenCap("default", "priority"), "default");
  });

  test("parses command aliases and strict CLI tier values", () => {
    assert.equal(parseCommandTier("off"), "default");
    assert.equal(parseCommandTier("standard"), "default");
    assert.equal(parseCommandTier("default"), "default");
    assert.equal(parseCommandTier("fast"), "priority");
    assert.equal(parseCommandTier("priority"), "priority");
    assert.equal(parseCommandTier("on"), "priority");
    assert.equal(parseCommandTier("ultra"), "ultrafast");
    assert.equal(parseCommandTier("ultrafast"), "ultrafast");
    assert.equal(parseCommandTier("turbo"), undefined);

    assert.equal(parseCliServiceTier("default"), "default");
    assert.equal(parseCliServiceTier("priority"), "priority");
    assert.equal(parseCliServiceTier("ultrafast"), "ultrafast");
    assert.equal(parseCliServiceTier("fast"), undefined);
    assert.equal(parseCliServiceTier("ultra"), undefined);

    assert.equal(isActiveTier("default"), false);
    assert.equal(isActiveTier("priority"), true);
    assert.equal(isActiveTier("ultrafast"), true);
  });
});

describe("fast-mode settings persistence", () => {
  test("resolves settings path from runtime PI_CODING_AGENT_DIR", () => {
    const dir = mkdtempSync(join(tmpdir(), "fast-mode-agent-dir-"));
    try {
      withEnv({ PI_CODING_AGENT_DIR: dir }, () => {
        assert.equal(resolveSettingsPath(), join(dir, "fast-mode.json"));
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("read-merge-writes desired while preserving unknown keys, shortcut, and iconStyle", () => {
    const dir = mkdtempSync(join(tmpdir(), "fast-mode-settings-"));
    const configPath = join(dir, "fast-mode.json");
    try {
      assert.deepEqual(loadFastModeSettings({ getConfigPath: () => configPath }), {
        desired: DEFAULT_DESIRED_TIER,
        iconStyle: "nf-md",
        rawPresent: false,
      });

      writeFileSync(
        configPath,
        JSON.stringify({ version: SETTINGS_VERSION, iconStyle: "unicode" }),
        "utf8",
      );
      assert.deepEqual(loadFastModeSettings({ getConfigPath: () => configPath }), {
        desired: DEFAULT_DESIRED_TIER,
        shortcut: undefined,
        iconStyle: "unicode",
        rawPresent: true,
      });

      writeFileSync(
        configPath,
        JSON.stringify({ version: SETTINGS_VERSION, desired: "off" }),
        "utf8",
      );
      assert.equal(loadFastModeSettings({ getConfigPath: () => configPath }).desired, "default");

      writeFileSync(
        configPath,
        JSON.stringify({
          version: SETTINGS_VERSION,
          desired: "default",
          shortcut: "ctrl+shift+f",
          iconStyle: "unicode",
          customUserKey: { keep: true },
        }),
        "utf8",
      );

      const saved = saveFastModeDesired("ultrafast", { getConfigPath: () => configPath });
      assert.equal(saved.ok, true);
      assert.equal(saved.settings.desired, "ultrafast");
      assert.equal(saved.settings.shortcut, "ctrl+shift+f");
      assert.equal(saved.settings.iconStyle, "unicode");

      const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
      assert.equal(raw.desired, "ultrafast");
      assert.equal(raw.shortcut, "ctrl+shift+f");
      assert.equal(raw.iconStyle, "unicode");
      assert.deepEqual(raw.customUserKey, { keep: true });
      assert.equal(existsSync(`${configPath}.lock`), false);

      if (process.platform !== "win32") {
        assert.equal(statSync(configPath).mode & 0o777, 0o600);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses to overwrite corrupt JSON or future schema versions", () => {
    const dir = mkdtempSync(join(tmpdir(), "fast-mode-corrupt-"));
    const configPath = join(dir, "fast-mode.json");
    try {
      writeFileSync(configPath, "{not valid json", "utf8");
      const loadedCorrupt = loadFastModeSettings({ getConfigPath: () => configPath });
      assert.equal(loadedCorrupt.desired, "default");
      assert.ok(loadedCorrupt.incompatible);

      const corruptSave = saveFastModeDesired("priority", { getConfigPath: () => configPath });
      assert.equal(corruptSave.ok, false);
      assert.equal(readFileSync(configPath, "utf8"), "{not valid json");

      const futureRaw = JSON.stringify({ version: SETTINGS_VERSION + 1, desired: "ultrafast" });
      writeFileSync(configPath, futureRaw, "utf8");
      const loadedFuture = loadFastModeSettings({ getConfigPath: () => configPath });
      assert.equal(loadedFuture.desired, "default");
      assert.ok(loadedFuture.incompatible?.includes("version"));

      const futureSave = saveFastModeDesired("priority", { getConfigPath: () => configPath });
      assert.equal(futureSave.ok, false);
      assert.equal(readFileSync(configPath, "utf8"), futureRaw);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reclaims stale dead-PID lock, never evicts a live PID lock even past 15s, and survives two-process race", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fast-mode-lock-"));
    const configPath = join(dir, "fast-mode.json");
    const lockDir = `${configPath}.lock`;
    try {
      // Stale lock owned by a dead PID should be reclaimed cleanly.
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(
        join(lockDir, "owner.dead-token.json"),
        JSON.stringify({ pid: 999_999_999, token: "dead-token", acquiredAt: Date.now() }),
      );
      const reclaimed = saveFastModeDesired("priority", {
        getConfigPath: () => configPath,
        sleepSync: () => {},
      });
      assert.equal(reclaimed.ok, true);
      assert.equal(reclaimed.settings.desired, "priority");
      assert.equal(existsSync(lockDir), false);

      // Lock owned by current live PID must NOT be evicted even if age exceeds 15s.
      const now = 1_000_000;
      mkdirSync(lockDir, { mode: 0o700 });
      const liveOwnerPath = join(lockDir, "owner.live-owner-token.json");
      writeFileSync(
        liveOwnerPath,
        JSON.stringify({ pid: process.pid, token: "live-owner-token", acquiredAt: now - 60_000 }),
      );
      const blocked = saveFastModeDesired("ultrafast", {
        getConfigPath: () => configPath,
        now: () => now,
        sleepSync: () => {},
      });
      assert.equal(blocked.ok, false);
      assert.match(blocked.error ?? "", /lock/i);
      assert.equal(existsSync(liveOwnerPath), true);
      const owner = JSON.parse(readFileSync(liveOwnerPath, "utf8")) as { token: string };
      assert.equal(owner.token, "live-owner-token");
      rmSync(lockDir, { recursive: true, force: true });

      // Two independent child processes running the real saveFastModeDesired race to reclaim the same dead-PID lock.
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(
        join(lockDir, "owner.stale-race.json"),
        JSON.stringify({ pid: 999_999_999, token: "stale-race", acquiredAt: Date.now() - 60_000 }),
      );
      const { spawn } = await import("node:child_process");
      const { pathToFileURL } = await import("node:url");
      const esbuild = await import("esbuild");
      const bundlePath = join(dir, "settings-worker.mjs");
      await esbuild.build({
        entryPoints: [join(process.cwd(), "extensions/fast-mode/src/settings.ts")],
        bundle: true,
        platform: "node",
        format: "esm",
        packages: "external",
        outfile: bundlePath,
      });
      const workerCode = `
        import { saveFastModeDesired } from ${JSON.stringify(pathToFileURL(bundlePath).href)};
        const cfgPath = process.argv[1];
        const tier = process.argv[2];
        const res = saveFastModeDesired(tier, { getConfigPath: () => cfgPath });
        if (!res.ok) {
          console.error(res.error);
          process.exit(2);
        }
      `;
      const runChild = (tier: string) =>
        new Promise<number>((resolve) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", workerCode, configPath, tier]);
          child.on("exit", (code) => resolve(code ?? 1));
        });
      const [c1, c2] = await Promise.all([runChild("priority"), runChild("ultrafast")]);
      assert.equal(c1, 0);
      assert.equal(c2, 0);
      assert.equal(existsSync(lockDir), false);
      const finalTier = (JSON.parse(readFileSync(configPath, "utf8")) as { desired: string }).desired;
      assert.ok(finalTier === "priority" || finalTier === "ultrafast");

      // Stale empty lock directory (e.g. crash between unlink and rmdir) is atomically replaced without race.
      mkdirSync(lockDir, { mode: 0o700 });
      const [e1, e2] = await Promise.all([runChild("priority"), runChild("ultrafast")]);
      assert.equal(e1, 0);
      assert.equal(e2, 0);
      assert.equal(existsSync(lockDir), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not spin-retry when lock directory fails with EACCES", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const { chmodSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "fast-mode-eacces-"));
    const configPath = join(dir, "fast-mode.json");
    const lockDir = `${configPath}.lock`;
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(join(lockDir, "owner.blocked.json"), JSON.stringify({ pid: process.pid, token: "x" }));
    chmodSync(lockDir, 0o000);
    let sleeps = 0;
    try {
      const result = saveFastModeDesired("priority", {
        getConfigPath: () => configPath,
        sleepSync: () => { sleeps += 1; },
      });
      assert.equal(result.ok, false);
      assert.equal(sleeps, 0);
      assert.match(result.error ?? "", /EACCES|permission/i);
    } finally {
      chmodSync(lockDir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
