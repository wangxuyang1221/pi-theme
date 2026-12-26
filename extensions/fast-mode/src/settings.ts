import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_SPEED_ICON_STYLE,
  normalizeIconStyle,
  type ServiceTier,
  type SpeedIconStyle,
} from "../../../shared/ui/service-tier.js";

export const SETTINGS_VERSION = 1;
export const DEFAULT_DESIRED_TIER: ServiceTier = "priority";
const LOCK_RETRY_ATTEMPTS = 25;
const LOCK_STALE_MS = 15_000;

export interface FastModeSettings {
  readonly desired: ServiceTier;
  readonly shortcut?: string;
  readonly iconStyle: SpeedIconStyle;
  readonly rawPresent: boolean;
  readonly incompatible?: string;
}

export interface SettingsStoreOptions {
  getConfigPath?: () => string;
  now?: () => number;
  sleepSync?: (ms: number) => void;
}

function defaultSleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidTier(value: unknown): value is ServiceTier {
  return value === "default" || value === "priority" || value === "ultrafast";
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function resolveSettingsPath(): string {
  return join(getAgentDir(), "fast-mode.json");
}

function parseSettingsObject(rawText: string): {
  record?: Record<string, unknown>;
  settings: FastModeSettings;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      settings: {
        desired: "default",
        iconStyle: DEFAULT_SPEED_ICON_STYLE,
        rawPresent: true,
        incompatible: "corrupt JSON",
      },
    };
  }
  if (!isPlainRecord(parsed)) {
    return {
      settings: {
        desired: "default",
        iconStyle: DEFAULT_SPEED_ICON_STYLE,
        rawPresent: true,
        incompatible: "invalid root type",
      },
    };
  }
  if (parsed.version !== undefined && (typeof parsed.version !== "number" || parsed.version > SETTINGS_VERSION)) {
    return {
      settings: {
        desired: "default",
        iconStyle: DEFAULT_SPEED_ICON_STYLE,
        rawPresent: true,
        incompatible: `unsupported version ${String(parsed.version)}`,
      },
    };
  }
  const desired = parsed.desired === undefined
    ? DEFAULT_DESIRED_TIER
    : isValidTier(parsed.desired)
      ? parsed.desired
      : "default";
  const shortcut = typeof parsed.shortcut === "string" && parsed.shortcut.trim().length > 0
    ? parsed.shortcut.trim()
    : undefined;
  const iconStyle = normalizeIconStyle(parsed.iconStyle);
  return {
    record: parsed,
    settings: {
      desired,
      shortcut,
      iconStyle,
      rawPresent: true,
    },
  };
}

export function loadFastModeSettings(options: SettingsStoreOptions = {}): FastModeSettings {
  const path = (options.getConfigPath ?? resolveSettingsPath)();
  if (!existsSync(path)) {
    return {
      desired: DEFAULT_DESIRED_TIER,
      iconStyle: DEFAULT_SPEED_ICON_STYLE,
      rawPresent: false,
    };
  }
  try {
    const content = readFileSync(path, "utf8");
    return parseSettingsObject(content).settings;
  } catch {
    return {
      desired: "default",
      iconStyle: DEFAULT_SPEED_ICON_STYLE,
      rawPresent: true,
      incompatible: "unreadable file",
    };
  }
}

function ownerFileName(token: string): string {
  return `owner.${token}.json`;
}

function tryReclaimStaleLock(lockDir: string, now: () => number): boolean {
  let entries: string[];
  try {
    entries = readdirSync(lockDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return true;
    if (code === "EACCES" || code === "EPERM") throw error;
    return false;
  }

  if (entries.length === 0) {
    try {
      const st = statSync(lockDir);
      if (now() - st.mtimeMs > LOCK_STALE_MS) {
        rmdirSync(lockDir);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  // Only reclaim owner markers belonging to dead PIDs (never evict a live PID).
  // Removing the exact observed generation file + non-recursive rmdir prevents
  // concurrent reclaimers from ever deleting a newer owner's lock.
  let reclaimedAny = false;
  for (const name of entries) {
    const filePath = join(lockDir, name);
    try {
      const raw = readFileSync(filePath, "utf8");
      const owner = JSON.parse(raw) as { pid?: number; acquiredAt?: number };
      if (typeof owner.pid === "number") {
        if (isProcessAlive(owner.pid)) {
          return false;
        }
        unlinkSync(filePath);
        reclaimedAny = true;
      } else {
        const st = statSync(filePath);
        if (now() - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(filePath);
          reclaimedAny = true;
        }
      }
    } catch {
      try {
        const st = statSync(filePath);
        if (now() - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(filePath);
          reclaimedAny = true;
        }
      } catch {
        // Already removed by another reclaimer.
      }
    }
  }

  if (reclaimedAny) {
    try {
      rmdirSync(lockDir);
      return true;
    } catch {
      // Directory is non-empty (another process already wrote a new owner) or gone.
      return false;
    }
  }
  return false;
}

function acquireOwnerLock(lockDir: string, now: () => number, sleepSync: (ms: number) => void): string {
  const token = `${process.pid}-${now()}-${randomBytes(8).toString("hex")}`;
  const parentDir = dirname(lockDir);

  for (let attempt = 0; attempt < LOCK_RETRY_ATTEMPTS; attempt++) {
    // Atomically publish lock + owner marker in a single POSIX rename(2) syscall:
    // create a private populated directory first, then rename it onto `lockDir`.
    // POSIX guarantees `rename(nonEmptyDir, nonEmptyDir)` fails with ENOTEMPTY/EEXIST,
    // eliminating any empty-directory race window for live writers.
    const stageDir = join(parentDir, `.fast-mode.lock-stage.${token}.${attempt}`);
    const stageOwner = join(stageDir, ownerFileName(token));
    try {
      mkdirSync(stageDir, { mode: 0o700 });
      writeFileSync(stageOwner, JSON.stringify({ pid: process.pid, token, acquiredAt: now() }), { mode: 0o600 });
      renameSync(stageDir, lockDir);
      return token;
    } catch (error) {
      try { unlinkSync(stageOwner); } catch {}
      try { rmdirSync(stageDir); } catch {}
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM") throw error;

      if (tryReclaimStaleLock(lockDir, now)) {
        continue;
      }

      sleepSync(15 + (attempt % 5) * 10);
    }
  }
  throw new Error("Timed out acquiring settings lock");
}

function releaseOwnerLock(lockDir: string, token: string): void {
  const ownerFile = join(lockDir, ownerFileName(token));
  try {
    unlinkSync(ownerFile);
  } catch {
    // Already removed.
  }
  try {
    rmdirSync(lockDir);
  } catch {
    // Lock already released or taken by a newer process.
  }
}

function syncDirectoryBestEffort(dir: string): void {
  if (process.platform === "win32") return;
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Some filesystems do not support directory fsync.
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

export interface SaveDesiredResult {
  readonly ok: boolean;
  readonly settings: FastModeSettings;
  readonly error?: string;
}

/**
 * Atomically persist `desired` inside a cross-process ownership-checked lock,
 * preserving unknown fields and refusing to overwrite corrupt or future-version files.
 */
export function saveFastModeDesired(desired: ServiceTier, options: SettingsStoreOptions = {}): SaveDesiredResult {
  const targetPath = (options.getConfigPath ?? resolveSettingsPath)();
  const dir = dirname(targetPath);
  const now = options.now ?? Date.now;
  const sleepSync = options.sleepSync ?? defaultSleepSync;
  const lockDir = `${targetPath}.lock`;

  let lockToken: string | undefined;
  let tempPath: string | undefined;
  let committed = false;

  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    lockToken = acquireOwnerLock(lockDir, now, sleepSync);

    let existingRecord: Record<string, unknown> = {};
    if (existsSync(targetPath)) {
      const parsed = parseSettingsObject(readFileSync(targetPath, "utf8"));
      if (parsed.settings.incompatible || !parsed.record) {
        return {
          ok: false,
          settings: parsed.settings,
          error: `Refusing to overwrite ${parsed.settings.incompatible ?? "invalid settings"}`,
        };
      }
      existingRecord = parsed.record;
    }

    const nextRecord: Record<string, unknown> = {
      ...existingRecord,
      version: SETTINGS_VERSION,
      desired,
    };
    const serialized = `${JSON.stringify(nextRecord, null, 2)}\n`;
    tempPath = join(dir, `.fast-mode.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);

    const fd = openSync(tempPath, "wx", 0o600);
    try {
      writeSync(fd, serialized, 0, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }

    renameSync(tempPath, targetPath);
    committed = true;
    tempPath = undefined;
    syncDirectoryBestEffort(dir);

    return {
      ok: true,
      settings: parseSettingsObject(serialized).settings,
    };
  } catch (error) {
    if (committed) {
      return {
        ok: true,
        settings: loadFastModeSettings(options),
      };
    }
    return {
      ok: false,
      settings: loadFastModeSettings(options),
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (tempPath) {
      try { rmSync(tempPath, { force: true }); } catch {}
    }
    if (lockToken) {
      releaseOwnerLock(lockDir, lockToken);
    }
  }
}
