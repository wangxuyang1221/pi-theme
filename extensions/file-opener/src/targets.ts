import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, extname, posix, win32 } from "node:path";
import {
  err,
  ok,
  type FileAccess,
  type FileInfo,
  type Reference,
  type Result,
  type Scope,
} from "./model.js";

const HEAD_BYTES = 4096;
const MAX_CACHE_ENTRIES = 512;
const POSITIVE_TTL_MS = 5_000;
const NEGATIVE_TTL_MS = 1_000;
const MAX_CONCURRENCY = 4;

const BUNDLE_SEGMENT_EXTS = new Set([
  ".app",
  ".bundle",
  ".framework",
  ".workflow",
  ".action",
  ".plugin",
  ".pkg",
  ".mpkg",
  ".prefpane",
  ".kext",
  ".osax",
  ".scptd",
]);

const HARD_REJECT_EXTS = new Set([
  // Windows executables, installers, launchers, script hosts
  ".exe", ".com", ".bat", ".cmd", ".dll", ".sys", ".drv", ".ocx", ".scr", ".cpl", ".pif",
  ".msi", ".msp", ".mst", ".msix", ".appx", ".appref-ms", ".application",
  ".vbs", ".vbe", ".jse", ".wsf", ".wsh", ".hta", ".lnk", ".url", ".scf",
  ".reg", ".inf", ".chm", ".msc", ".gadget",
  // macOS bundles, launchers, packages, shortcuts
  ".app", ".command", ".tool", ".scpt", ".scptd", ".applescript", ".webloc",
  ".inetloc", ".dmg", ".pkg", ".mpkg", ".terminal", ".osax",
  // Linux / cross-platform launchers, packages, compiled artifacts
  ".desktop", ".directory", ".appimage", ".run", ".bin", ".so", ".dylib",
  ".deb", ".rpm", ".flatpak", ".snap", ".jar", ".jnlp", ".class",
  ".pyc", ".pyo", ".wasm", ".o", ".obj", ".a", ".lib",
]);

const SCRIPT_EDITOR_ONLY_EXTS = new Set([
  ".sh", ".bash", ".zsh", ".fish", ".ksh", ".csh", ".tcsh",
  ".ps1", ".psm1", ".psd1",
  ".py", ".pyw", ".pl", ".rb", ".php", ".lua",
]);

const WINDOWS_SCRIPT_EDITOR_ONLY_EXTS = new Set([
  ".js", ".mjs", ".cjs",
]);

const VIEWABLE_TEXT_EXTS = new Set([
  ".ts", ".tsx", ".jsx", ".js", ".mjs", ".cjs",
  ".css", ".scss", ".sass", ".less", ".html", ".htm", ".vue", ".svelte", ".astro",
  ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".rs", ".go", ".java", ".kt", ".kts",
  ".swift", ".cs", ".fs", ".scala", ".zig", ".nim", ".ex", ".exs", ".erl", ".hs", ".ml",
  ".sql", ".graphql", ".gql", ".proto", ".prisma", ".tf", ".hcl", ".nix", ".cmake", ".mk",
  ".md", ".mdx", ".markdown", ".txt", ".rtf", ".rst", ".adoc", ".org", ".log", ".diff", ".patch",
  ".json", ".jsonc", ".jsonl", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".env",
  ".xml", ".svg", ".csv", ".tsv", ".lock", ".editorconfig", ".gitignore", ".gitattributes",
  ".npmrc", ".nvmrc", ".prettierrc", ".eslintrc", ".browserslistrc", ".dockerignore",
]);

const VIEWABLE_EXTENSIONLESS_NAMES = new Set([
  "makefile", "dockerfile", "containerfile", "justfile", "procfile",
  "gemfile", "rakefile", "vagrantfile", "license", "changelog", "readme",
  "codeowners", "authors", "notice", "owners", "build", "workspace",
]);

const WINDOWS_RESERVED_NAMES = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

export function defaultPathExt(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): readonly string[] {
  if (platform !== "win32") return [];
  const raw = env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";
  return raw
    .split(";")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.startsWith("."));
}

/**
 * Resolve a parsed reference strictly against `scope.cwd` and `scope.home`.
 * Never searches parent/child directories or falls back to `process.cwd()`.
 */
export function resolveLocal(ref: Reference, scope: Scope): Result<string> {
  const pathApi = scope.platform === "win32" ? win32 : posix;
  let candidate = ref.path;
  if (!candidate) return err("syntax", "Empty path");

  if (scope.platform === "win32") {
    // Reject UNC, device namespaces, drive-relative paths (`C:foo`), and ADS (`file.txt:stream`).
    if (candidate.startsWith("\\\\") || candidate.startsWith("//")) {
      return err("unsafe", "UNC and device namespace paths are not allowed");
    }
    if (/^[A-Za-z]:(?![\\/])/.test(candidate)) {
      return err("syntax", "Drive-relative Windows paths are not supported");
    }
    const colonAfterDrive = /^[A-Za-z]:[\\/]/.test(candidate) ? candidate.indexOf(":", 2) : candidate.indexOf(":");
    if (colonAfterDrive !== -1) {
      return err("unsafe", "Alternate data stream paths are not allowed");
    }
    if (candidate.startsWith("~/") || candidate.startsWith("~\\")) {
      if (!scope.home) return err("missing", "Home directory unavailable");
      candidate = pathApi.join(scope.home, candidate.slice(2));
    }
    const resolved = pathApi.isAbsolute(candidate)
      ? pathApi.resolve(candidate)
      : pathApi.resolve(scope.cwd, candidate);
    if (!/^[A-Za-z]:\\/.test(resolved)) {
      return err("unsafe", "Resolved Windows path must be on a local drive");
    }
    const segments = resolved.slice(3).split("\\").filter(Boolean);
    for (const seg of segments) {
      if (WINDOWS_RESERVED_NAMES.test(seg) || seg.endsWith(" ") || seg.endsWith(".")) {
        return err("unsafe", `Invalid Windows path segment "${seg}"`);
      }
    }
    return ok(resolved);
  }

  // POSIX
  if (candidate.includes("\\") || /^[A-Za-z]:[\\/]/.test(candidate)) {
    return err("syntax", "Windows paths are not supported on POSIX");
  }
  if (candidate.startsWith("//")) {
    return err("unsafe", "Network paths are not allowed");
  }
  if (candidate.startsWith("~/")) {
    if (!scope.home) return err("missing", "Home directory unavailable");
    candidate = pathApi.join(scope.home, candidate.slice(2));
  }
  const resolved = pathApi.isAbsolute(candidate)
    ? pathApi.resolve(candidate)
    : pathApi.resolve(scope.cwd, candidate);
  return ok(resolved);
}

function hasBundleSegment(filePath: string, platform: NodeJS.Platform): boolean {
  const segments = filePath.split(platform === "win32" ? /[\\/]/ : /\//).filter(Boolean);
  for (const seg of segments) {
    const ext = extname(seg).toLowerCase();
    if (ext && BUNDLE_SEGMENT_EXTS.has(ext)) {
      return true;
    }
  }
  return false;
}

function hasBinaryExecutableMagic(head: Uint8Array): boolean {
  if (head.length < 4) return false;
  const b0 = head[0]!;
  const b1 = head[1]!;
  const b2 = head[2]!;
  const b3 = head[3]!;

  // ELF: 7F 45 4C 46
  if (b0 === 0x7f && b1 === 0x45 && b2 === 0x4c && b3 === 0x46) return true;
  // Wasm: 00 61 73 6D
  if (b0 === 0x00 && b1 === 0x61 && b2 === 0x73 && b3 === 0x6d) return true;
  // Mach-O 32/64 & FAT (big and little endian)
  const u32 = ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
  if (
    u32 === 0xfeedface || u32 === 0xcefaedfe
    || u32 === 0xfeedfacf || u32 === 0xcffaedfe
    || u32 === 0xcafebabe || u32 === 0xbebafeca
    || u32 === 0xcafebabf || u32 === 0xbfbafeca
  ) {
    return true;
  }
  // Windows LNK Shell Link header: 4C 00 00 00 01 14 02 00
  if (
    head.length >= 8
    && b0 === 0x4c && b1 === 0x00 && b2 === 0x00 && b3 === 0x00
    && head[4] === 0x01 && head[5] === 0x14 && head[6] === 0x02 && head[7] === 0x00
  ) {
    return true;
  }
  // Windows PE ("MZ" + PE\0\0 at e_lfanew, or "MZ" with NUL bytes in DOS header)
  if (b0 === 0x4d && b1 === 0x5a && head.length >= 64) {
    const peOffset = head[60]! | (head[61]! << 8) | (head[62]! << 16) | (head[63]! << 24);
    if (
      peOffset >= 64
      && peOffset + 4 <= head.length
      && head[peOffset] === 0x50
      && head[peOffset + 1] === 0x45
      && head[peOffset + 2] === 0x00
      && head[peOffset + 3] === 0x00
    ) {
      return true;
    }
    // Check if the DOS header region contains NUL bytes (distinguishes real DOS/PE binaries from plain text like "MZ note").
    for (let i = 2; i < Math.min(head.length, 64); i++) {
      if (head[i] === 0x00) return true;
    }
  }
  return false;
}

function decodeUtf8TextPrefix(head: Uint8Array): string | undefined {
  for (let i = 0; i < head.length; i++) {
    if (head[i] === 0x00) return undefined;
  }
  // Trim up to 3 trailing bytes in case a multi-byte UTF-8 character was split at HEAD_BYTES boundary.
  let slice = head;
  if (head.length === HEAD_BYTES) {
    let trim = 0;
    while (trim < 3 && slice.length > 0 && (slice[slice.length - 1]! & 0xc0) === 0x80) {
      slice = slice.subarray(0, slice.length - 1);
      trim++;
    }
    if (slice.length > 0 && (slice[slice.length - 1]! & 0xc0) === 0xc0) {
      slice = slice.subarray(0, slice.length - 1);
    }
  }
  try {
    return utf8FatalDecoder.decode(slice);
  } catch {
    return undefined;
  }
}

function stripBom(text: string): string {
  return text.startsWith("\ufeff") ? text.slice(1) : text;
}

function hasTextLauncherHeader(text: string): boolean {
  const trimmed = stripBom(text).trimStart();
  return trimmed.startsWith("[Desktop Entry]") || trimmed.startsWith("[InternetShortcut]");
}

function matchesVerifiedBinaryMedia(ext: string, head: Uint8Array): boolean {
  if (ext === ".pdf") {
    return head.length >= 5
      && head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46 && head[4] === 0x2d;
  }
  if (ext === ".png") {
    return head.length >= 8
      && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
      && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a;
  }
  if (ext === ".jpg" || ext === ".jpeg") {
    return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  }
  if (ext === ".gif") {
    return head.length >= 6
      && head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38
      && (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61;
  }
  if (ext === ".webp") {
    return head.length >= 12
      && head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46
      && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50;
  }
  if (ext === ".bmp") {
    return head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d;
  }
  if (ext === ".tif" || ext === ".tiff") {
    return head.length >= 4 && (
      (head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a && head[3] === 0x00)
      || (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0x00 && head[3] === 0x2a)
    );
  }
  return false;
}

/**
 * Classify a regular file using both literal and real paths, POSIX mode bits, and content prefix.
 * Returns `"view"` (safe for OS default or explicit editor), `"editorOnly"` (safe only for explicit editor),
 * or `err("unsafe")` (blocked everywhere).
 */
export function classifyFile(
  paths: readonly string[],
  mode: number,
  head: Uint8Array,
  scope: Scope,
): Result<FileAccess> {
  if (hasBinaryExecutableMagic(head)) {
    return err("unsafe", "Executable binary content is blocked");
  }

  const exts: string[] = [];
  const bases: string[] = [];
  for (const p of paths) {
    if (hasBundleSegment(p, scope.platform)) {
      return err("unsafe", "Application bundles and packages are blocked");
    }
    const base = (scope.platform === "win32" ? win32.basename(p) : basename(p)).toLowerCase();
    const ext = extname(base).toLowerCase();
    bases.push(base);
    exts.push(ext);
    if (ext && HARD_REJECT_EXTS.has(ext)) {
      return err("unsafe", `Blocked file type "${ext}"`);
    }
  }

  const text = decodeUtf8TextPrefix(head);
  if (text !== undefined && hasTextLauncherHeader(text)) {
    return err("unsafe", "Desktop and shortcut launchers are blocked");
  }

  const hasPosixExecBit = scope.platform !== "win32" && (mode & 0o111) !== 0;
  if (hasPosixExecBit) {
    return err("unsafe", "Directly executable files are blocked");
  }

  const hasShebang = text !== undefined && stripBom(text).startsWith("#!");
  const pathExtSet = scope.platform === "win32" ? new Set(scope.pathExt.map((e) => e.toLowerCase())) : undefined;

  const isScriptExt = exts.some((ext) => (
    SCRIPT_EDITOR_ONLY_EXTS.has(ext)
    || (scope.platform === "win32" && (WINDOWS_SCRIPT_EDITOR_ONLY_EXTS.has(ext) || Boolean(pathExtSet?.has(ext))))
  ));

  if (hasShebang || isScriptExt) {
    if (text === undefined) {
      return err("unsafe", "Executable non-text file is blocked");
    }
    return ok("editorOnly");
  }

  // Verified binary documents & images (checked against realpath extension, the last item in `exts`).
  const primaryExt = exts[exts.length - 1] ?? "";
  if (matchesVerifiedBinaryMedia(primaryExt, head)) {
    return ok("view");
  }

  // Non-executable UTF-8 text files.
  if (text !== undefined) {
    const primaryBase = bases[bases.length - 1] ?? "";
    const isKnownViewableText =
      VIEWABLE_TEXT_EXTS.has(primaryExt)
      || VIEWABLE_EXTENSIONLESS_NAMES.has(primaryBase)
      || (primaryBase.startsWith(".") && primaryBase.length > 1);
    if (isKnownViewableText) {
      return ok("view");
    }
    // Unknown UTF-8 text extensions are safe in explicit editors, never blindly delegated to OS defaults.
    return ok("editorOnly");
  }

  return err("unsafe", "Unverified binary file type is blocked");
}

/**
 * Inspect an absolute path on disk: resolve realpath, open read-only FD without following final symlink
 * (`O_NOFOLLOW | O_NONBLOCK` on POSIX), verify regular file via `fstat`, read header prefix, and classify.
 */
export async function inspectTarget(
  absolute: string,
  scope: Scope,
  signal?: AbortSignal,
): Promise<Result<FileInfo>> {
  if (signal?.aborted) return err("stale", "Cancelled");

  // Early path-level check before touching symlinks.
  if (hasBundleSegment(absolute, scope.platform)) {
    return err("unsafe", "Application bundles and packages are blocked");
  }
  const literalExt = extname(absolute).toLowerCase();
  if (literalExt && HARD_REJECT_EXTS.has(literalExt)) {
    return err("unsafe", `Blocked file type "${literalExt}"`);
  }

  let real: string;
  try {
    real = await realpath(absolute);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return err("missing", "File does not exist");
    if (code === "ELOOP") return err("unsafe", "Symlink loop");
    if (code === "EACCES" || code === "EPERM") return err("unreadable", "Permission denied");
    return err("unreadable", `Cannot resolve path: ${code ?? "error"}`);
  }

  if (signal?.aborted) return err("stale", "Cancelled");

  try {
    const preStat = await lstat(real);
    if (!preStat.isFile()) {
      return err("notFile", preStat.isDirectory() ? "Target is a directory" : "Target is not a regular file");
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return err("missing", "File does not exist");
    return err("unreadable", `Cannot stat file: ${code ?? "error"}`);
  }

  const flags =
    fsConstants.O_RDONLY
    | (scope.platform !== "win32" ? (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0) : 0);

  let handle;
  try {
    handle = await open(real, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return err("missing", "File does not exist");
    if (code === "EISDIR") return err("notFile", "Target is a directory");
    if (code === "ELOOP") return err("unsafe", "Unexpected symlink during open");
    return err("unreadable", `Cannot open file: ${code ?? "error"}`);
  }

  try {
    const fstatInfo = await handle.stat({ bigint: true });
    if (!fstatInfo.isFile()) {
      return err("notFile", fstatInfo.isDirectory() ? "Target is a directory" : "Target is not a regular file");
    }

    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buf, 0, HEAD_BYTES, 0);
    const head = buf.subarray(0, bytesRead);
    const access = classifyFile([absolute, real], Number(fstatInfo.mode), head, scope);
    if (!access.ok) return access;

    return ok({
      absolute,
      real,
      id: {
        dev: fstatInfo.dev,
        ino: fstatInfo.ino,
        mtimeNs: fstatInfo.mtimeNs,
        size: fstatInfo.size,
      },
      access: access.value,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return err("unreadable", `Cannot read file: ${code ?? "error"}`);
  } finally {
    await handle.close().catch(() => {});
  }
}

export interface TargetChecks {
  lookup(absolute: string, signal?: AbortSignal): Promise<Result<FileInfo>>;
  invalidateNegative(): void;
  invalidatePaths(paths: Iterable<string>): void;
  clear(): void;
}

interface CacheEntry {
  readonly result: Result<FileInfo>;
  readonly expiresAt: number;
}

/**
 * Bounded LRU cache with concurrency limit and in-flight request coalescing per canonical absolute path.
 */
export function createTargetChecks(
  probe: typeof inspectTarget,
  scope: Scope,
  now: () => number = Date.now,
): TargetChecks {
  const cache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<Result<FileInfo>>>();
  const queue: Array<() => void> = [];
  let active = 0;

  const schedule = <T>(fn: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const run = () => {
        active++;
        fn()
          .then(resolve, reject)
          .finally(() => {
            active--;
            const next = queue.shift();
            if (next) next();
          });
      };
      if (active < MAX_CONCURRENCY) {
        run();
      } else {
        queue.push(run);
      }
    });

  const touchLru = (key: string, entry: CacheEntry): void => {
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  };

  return {
    lookup(absolute: string, signal?: AbortSignal): Promise<Result<FileInfo>> {
      const ts = now();
      const cached = cache.get(absolute);
      if (cached && cached.expiresAt > ts) {
        touchLru(absolute, cached);
        return Promise.resolve(cached.result);
      }
      if (cached) cache.delete(absolute);

      const pending = inflight.get(absolute);
      if (pending) return pending;

      const task = schedule(() => probe(absolute, scope, signal))
        .then((result) => {
          inflight.delete(absolute);
          if (!signal?.aborted) {
            const ttl = result.ok ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS;
            touchLru(absolute, { result, expiresAt: now() + ttl });
          }
          return result;
        })
        .catch(() => {
          inflight.delete(absolute);
          return err<FileInfo>("unreadable", "File inspection failed");
        });

      inflight.set(absolute, task);
      return task;
    },
    invalidateNegative(): void {
      for (const [key, entry] of cache) {
        if (!entry.result.ok) {
          cache.delete(key);
        }
      }
    },
    invalidatePaths(paths: Iterable<string>): void {
      for (const p of paths) {
        cache.delete(p);
      }
    },
    clear(): void {
      cache.clear();
      inflight.clear();
    },
  };
}
