import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  CODEX_BASE_URL,
  buildCodexOAuthRouteFromToken,
  type CatalogSnapshotStore,
  type VerifiedSubscriptionRoute,
} from "./catalog.js";
import type { FastModeSettings } from "./settings.js";

const EXPIRY_SAFETY_BUFFER_MS = 60_000;

// Fail-closed allowlist of CLI flags guaranteed not to change provider, model, auth,
// mode, session restoration, service tier, or installed extensions.
const SAFE_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "--no-session",
  "--no-skills",
  "--no-context-files",
  "--no-prompt-templates",
  "--no-themes",
  "--no-tools",
  "--verbose",
]);

const SAFE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--thinking",
  "--use-theme",
]);

// Known companion packages guaranteed not to register or override `openai-codex` providers.
// Any other configured package or extension fails closed so speculative prefetch never
// fires before a third-party provider extension can claim `openai-codex`.
const SAFE_COMPANION_PACKAGES: ReadonlySet<string> = new Set([
  "fast-mode",
  "inline-skills",
  "antigravity-ui",
  "claude-code-ui",
  "codex-ui",
  "file-opener",
]);

export interface SpeculativePrefetchOptions {
  readonly enabled?: boolean;
  readonly argv?: readonly string[];
  readonly isTTY?: boolean;
  readonly agentDir?: string;
  readonly cwd?: string;
  readonly nowWallMs?: () => number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalJsonObject(path: string): { status: "missing" } | { status: "invalid" } | { status: "ok"; value: Record<string, unknown> } {
  if (!existsSync(path)) return { status: "missing" };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return isPlainRecord(parsed) ? { status: "ok", value: parsed } : { status: "invalid" };
  } catch {
    return { status: "invalid" };
  }
}

export function isSafeSpeculativeArgv(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (SAFE_BOOLEAN_FLAGS.has(token)) {
      continue;
    }
    const eqIndex = token.indexOf("=");
    if (eqIndex > 0) {
      const flag = token.slice(0, eqIndex);
      if (SAFE_VALUE_FLAGS.has(flag) && token.length > eqIndex + 1) {
        continue;
      }
      return false;
    }
    if (SAFE_VALUE_FLAGS.has(token)) {
      if (i + 1 >= argv.length) return false;
      i += 1;
      continue;
    }
    return false;
  }
  return true;
}

function hasCustomCodexProviderOverride(path: string): boolean {
  const result = readOptionalJsonObject(path);
  if (result.status === "missing") return false;
  if (result.status === "invalid") return true;
  const providers = result.value.providers;
  if (providers === undefined) return false;
  if (!isPlainRecord(providers)) return true;
  return Object.hasOwn(providers, "openai-codex") && providers["openai-codex"] !== undefined;
}

function isLoadableExtensionFilename(name: string): boolean {
  return name.endsWith(".ts") || name.endsWith(".js");
}

/**
 * Mirrors Pi's `discoverExtensionsInDir` so any loadable extension in `<agentDir>/extensions`
 * or `<cwd>/.pi/extensions` blocks speculative prefetch while ignoring non-extension files.
 */
function hasDiscoverableExtensionsInDir(dir: string): boolean {
  if (!existsSync(dir)) return false;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return true;
  }
  for (const entry of entries) {
    const entryPath = join(dir, entry.name);
    let isFile = entry.isFile();
    let isDir = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        const st = statSync(entryPath);
        isFile = st.isFile();
        isDir = st.isDirectory();
      } catch {
        // Broken symlink cannot load an extension, ignore.
        continue;
      }
    }
    if (isFile && isLoadableExtensionFilename(entry.name)) {
      return true;
    }
    if (isDir) {
      if (existsSync(join(entryPath, "index.ts")) || existsSync(join(entryPath, "index.js"))) {
        return true;
      }
      const manifest = readOptionalJsonObject(join(entryPath, "package.json"));
      if (manifest.status === "invalid") return true;
      if (manifest.status === "ok" && isPlainRecord(manifest.value.pi)) {
        const exts = manifest.value.pi.extensions;
        if (Array.isArray(exts) && exts.length > 0) return true;
      }
    }
  }
  return false;
}

function isKnownSafePackageEntry(entry: unknown, baseDir: string): boolean {
  if (typeof entry !== "string" || entry.trim().length === 0) return false;
  const raw = entry.trim();
  // Reject non-local specs (npm:/git:/https:) because their installed contents are not verified locally.
  if (/^(?:npm:|git:|https?:|ssh:|github:)/i.test(raw)) return false;
  const resolvedDir = isAbsolute(raw) ? raw : resolve(baseDir, raw);
  const manifest = readOptionalJsonObject(join(resolvedDir, "package.json"));
  if (manifest.status !== "ok") return false;
  const pkgName = manifest.value.name;
  if (typeof pkgName !== "string" || !SAFE_COMPANION_PACKAGES.has(pkgName)) {
    return false;
  }
  const piField = manifest.value.pi;
  if (piField !== undefined) {
    if (!isPlainRecord(piField)) return false;
    const exts = piField.extensions;
    if (exts !== undefined) {
      if (!Array.isArray(exts)) return false;
      if (exts.length > 1 || (exts.length === 1 && exts[0] !== "./dist/index.js")) {
        return false;
      }
    }
  }
  return true;
}

function hasUnknownConfiguredExtensionsOrPackages(
  settingsObj: Record<string, unknown>,
  baseDir: string,
): boolean {
  if (settingsObj.extensions !== undefined) {
    if (!Array.isArray(settingsObj.extensions) || settingsObj.extensions.length > 0) {
      return true;
    }
  }
  if (settingsObj.packages !== undefined) {
    if (!Array.isArray(settingsObj.packages)) {
      return true;
    }
    for (const pkg of settingsObj.packages) {
      if (!isKnownSafePackageEntry(pkg, baseDir)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Conservatively pre-verify whether an interactive startup is guaranteed to target the
 * official default `openai-codex` ChatGPT OAuth route so the read-only catalog GET can
 * overlap host initialization. Returns `undefined` on any ambiguity or override.
 */
export function maybeBuildSpeculativeCodexRoute(params: {
  readonly store: CatalogSnapshotStore;
  readonly initialSettings: FastModeSettings;
  readonly isOffline: () => boolean;
  readonly options?: SpeculativePrefetchOptions;
}): VerifiedSubscriptionRoute | undefined {
  const { store, initialSettings, isOffline, options } = params;
  if (isOffline()) return undefined;
  if (initialSettings.incompatible || initialSettings.desired === "default") return undefined;

  const isTTY = options?.isTTY ?? Boolean(process.stdout.isTTY);
  if (!isTTY) return undefined;

  const argv = options?.argv ?? process.argv.slice(2);
  if (!isSafeSpeculativeArgv(argv)) return undefined;

  const agentDir = options?.agentDir ?? getAgentDir();
  const cwd = options?.cwd ?? process.cwd();
  const nowWallMs = (options?.nowWallMs ?? Date.now)();

  const globalSettings = readOptionalJsonObject(join(agentDir, "settings.json"));
  if (globalSettings.status !== "ok") return undefined;

  if (globalSettings.value.defaultProvider !== "openai-codex") return undefined;
  const rawDefaultModel = globalSettings.value.defaultModel;
  if (typeof rawDefaultModel !== "string" || rawDefaultModel.trim().length === 0) return undefined;
  if (Array.isArray(globalSettings.value.enabledModels) && globalSettings.value.enabledModels.length > 0) {
    return undefined;
  }
  if (hasUnknownConfiguredExtensionsOrPackages(globalSettings.value, agentDir)) {
    return undefined;
  }

  const projectSettings = readOptionalJsonObject(join(cwd, ".pi", "settings.json"));
  if (projectSettings.status === "invalid") return undefined;
  if (projectSettings.status === "ok") {
    const pv = projectSettings.value;
    if (
      pv.defaultProvider !== undefined
      || pv.defaultModel !== undefined
      || (Array.isArray(pv.enabledModels) && pv.enabledModels.length > 0)
      || hasUnknownConfiguredExtensionsOrPackages(pv, join(cwd, ".pi"))
    ) {
      return undefined;
    }
  }

  if (
    hasDiscoverableExtensionsInDir(join(agentDir, "extensions"))
    || hasDiscoverableExtensionsInDir(join(cwd, ".pi", "extensions"))
  ) {
    return undefined;
  }

  if (
    hasCustomCodexProviderOverride(join(agentDir, "models.json"))
    || hasCustomCodexProviderOverride(join(cwd, ".pi", "models.json"))
  ) {
    return undefined;
  }

  const authFile = readOptionalJsonObject(join(agentDir, "auth.json"));
  if (authFile.status !== "ok") return undefined;
  const codexAuth = authFile.value["openai-codex"];
  if (!isPlainRecord(codexAuth)) return undefined;
  if (codexAuth.type !== "oauth") return undefined;
  if (typeof codexAuth.access !== "string" || codexAuth.access.length === 0) return undefined;
  if (typeof codexAuth.expires !== "number" || !Number.isFinite(codexAuth.expires)) return undefined;
  if (codexAuth.expires <= nowWallMs + EXPIRY_SAFETY_BUFFER_MS) return undefined;

  const expectedAccountId = typeof codexAuth.accountId === "string" && codexAuth.accountId.length > 0
    ? codexAuth.accountId
    : undefined;

  return buildCodexOAuthRouteFromToken({
    store,
    baseUrl: CODEX_BASE_URL,
    modelId: rawDefaultModel.trim(),
    accessToken: codexAuth.access,
    expectedAccountId,
  });
}
