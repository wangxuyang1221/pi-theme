import { readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, join, posix, win32 } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  err,
  ok,
  type CommandSpec,
  type ConfigV1,
  type EditorMatch,
  type EditorSpec,
  type Result,
  type Settings,
  type Variants,
} from "./model.js";
import { BUILTIN_EDITOR_PRESETS, RESERVED_EDITOR_IDS } from "./presets.js";

export const CONFIG_VERSION = 1 as const;
export const MAX_CONFIG_BYTES = 64 * 1024;

const EDITOR_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const ASSOCIATION_KEY_RE = /^\.[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

const BLOCKED_URI_SCHEMES = new Set([
  "file",
  "http",
  "https",
  "mailto",
  "data",
  "javascript",
  "vbscript",
  "command",
  "shell",
  "powershell",
  "ms-settings",
  "pi-file-opener",
]);

const SHELL_INTERPRETER_BASENAMES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ash",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "wscript",
  "wscript.exe",
  "cscript",
  "cscript.exe",
  "mshta",
  "mshta.exe",
  "rundll32",
  "rundll32.exe",
  "node",
  "node.exe",
  "python",
  "python3",
  "python.exe",
  "perl",
  "ruby",
  "php",
  "osascript",
]);

const EVAL_FLAG_RE = /^(?:-c|\/c|-e|--eval|-command|-encodedcommand|-enc)$/i;

const VARIANT_ALLOWED_PLACEHOLDERS: Readonly<Record<keyof Variants<unknown>, ReadonlySet<string>>> = {
  file: new Set(["file", "uriPath", "fileUrl"]),
  line: new Set(["file", "uriPath", "fileUrl", "line"]),
  point: new Set(["file", "uriPath", "fileUrl", "line", "column"]),
  range: new Set(["file", "uriPath", "fileUrl", "line", "endLine"]),
};

const VARIANT_REQUIRED_PLACEHOLDERS: Readonly<Record<keyof Variants<unknown>, readonly string[]>> = {
  file: [],
  line: ["line"],
  point: ["line", "column"],
  range: ["line", "endLine"],
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string): Result<void> {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      return err("config", `Unexpected key "${key}" in ${label}`);
    }
  }
  return ok(undefined);
}

function validateExecutable(executable: unknown, platform: NodeJS.Platform, label: string): Result<string> {
  if (typeof executable !== "string" || executable.length === 0 || CONTROL_CHAR_RE.test(executable)) {
    return err("config", `${label}.executable must be a non-empty string without control characters`);
  }
  if (PLACEHOLDER_RE.test(executable)) {
    PLACEHOLDER_RE.lastIndex = 0;
    return err("config", `${label}.executable cannot contain placeholders`);
  }
  PLACEHOLDER_RE.lastIndex = 0;

  const isNativeAbsolute = platform === "win32"
    ? win32.isAbsolute(executable) && /^[A-Za-z]:\\/.test(executable)
    : posix.isAbsolute(executable);
  if (!isNativeAbsolute) {
    return err("config", `${label}.executable must be a native absolute path`);
  }
  if (platform === "win32" && !executable.toLowerCase().endsWith(".exe")) {
    return err("config", `${label}.executable must target a .exe binary on Windows`);
  }
  const base = (platform === "win32" ? win32.basename(executable) : posix.basename(executable)).toLowerCase();
  if (SHELL_INTERPRETER_BASENAMES.has(base)) {
    return err("config", `${label}.executable cannot be a shell or script interpreter (${base})`);
  }
  return ok(executable);
}

function validateArgVariant(
  args: unknown,
  variant: keyof Variants<unknown>,
  label: string,
): Result<readonly string[]> {
  if (!Array.isArray(args) || args.length === 0) {
    return err("config", `${label}.${variant} must be a non-empty string array`);
  }
  const allowed = VARIANT_ALLOWED_PLACEHOLDERS[variant];
  let filePlaceholderCount = 0;
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const item = args[i];
    if (typeof item !== "string" || item.length === 0 || CONTROL_CHAR_RE.test(item)) {
      return err("config", `${label}.${variant}[${i}] must be a non-empty string without control characters`);
    }
    if (EVAL_FLAG_RE.test(item.trim())) {
      return err("config", `${label}.${variant}[${i}] uses disallowed evaluation flag "${item}"`);
    }
    PLACEHOLDER_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PLACEHOLDER_RE.exec(item)) !== null) {
      const name = match[1]!;
      if (name === "uriPath" || name === "fileUrl") {
        return err("config", `${label}.${variant}[${i}] cannot use {${name}} in command args; use {file}`);
      }
      if (!allowed.has(name)) {
        return err("config", `${label}.${variant}[${i}] uses unsupported placeholder {${name}}`);
      }
      if (name === "file") filePlaceholderCount++;
      seen.add(name);
    }
    normalized.push(item);
  }

  if (filePlaceholderCount !== 1) {
    return err("config", `${label}.${variant} must contain exactly one {file} placeholder`);
  }
  for (const required of VARIANT_REQUIRED_PLACEHOLDERS[variant]) {
    if (!seen.has(required)) {
      return err("config", `${label}.${variant} must contain placeholder {${required}}`);
    }
  }
  return ok(normalized);
}

function validateUriTemplate(
  template: unknown,
  variant: keyof Variants<unknown>,
  label: string,
): Result<string> {
  if (typeof template !== "string" || template.length === 0 || CONTROL_CHAR_RE.test(template)) {
    return err("config", `${label}.${variant} must be a non-empty string without control characters`);
  }
  if (/\s/.test(template) || template.includes("\\")) {
    return err("config", `${label}.${variant} cannot contain whitespace or backslashes`);
  }

  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\/([^/?#{}]+)(.*)$/i.exec(template);
  if (!schemeMatch) {
    return err("config", `${label}.${variant} must start with a static scheme://authority`);
  }
  const scheme = schemeMatch[1]!.toLowerCase();
  const authority = schemeMatch[2]!;
  const remainder = schemeMatch[3]!;
  if (BLOCKED_URI_SCHEMES.has(scheme)) {
    return err("config", `${label}.${variant} uses disallowed URI scheme "${scheme}:"`);
  }
  if (authority.includes("@")) {
    return err("config", `${label}.${variant} cannot include credentials in authority`);
  }

  const allowed = VARIANT_ALLOWED_PLACEHOLDERS[variant];
  let filePlaceholderCount = 0;
  const seen = new Set<string>();

  const queryIndex = remainder.indexOf("?");
  const hashIndex = remainder.indexOf("#");
  const pathEnd = queryIndex === -1
    ? (hashIndex === -1 ? remainder.length : hashIndex)
    : (hashIndex === -1 ? queryIndex : Math.min(queryIndex, hashIndex));

  PLACEHOLDER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLACEHOLDER_RE.exec(remainder)) !== null) {
    const name = match[1]!;
    if (!allowed.has(name)) {
      return err("config", `${label}.${variant} uses unsupported placeholder {${name}}`);
    }
    if (name === "file" || name === "uriPath" || name === "fileUrl") {
      filePlaceholderCount++;
      if (name === "uriPath" && match.index >= pathEnd) {
        return err("config", `${label}.${variant} can only use {uriPath} in the URI path`);
      }
      if ((name === "file" || name === "fileUrl") && (queryIndex === -1 || match.index < queryIndex || (hashIndex !== -1 && match.index > hashIndex))) {
        return err("config", `${label}.${variant} can only use {${name}} in the URI query string`);
      }
    }
    if (hashIndex !== -1 && match.index > hashIndex) {
      return err("config", `${label}.${variant} cannot place placeholders inside a URI fragment`);
    }
    seen.add(name);
  }

  if (filePlaceholderCount !== 1) {
    return err("config", `${label}.${variant} must contain exactly one {file}, {fileUrl}, or {uriPath} placeholder`);
  }
  for (const required of VARIANT_REQUIRED_PLACEHOLDERS[variant]) {
    if (!seen.has(required)) {
      return err("config", `${label}.${variant} must contain placeholder {${required}}`);
    }
  }

  // Verify the template parses as a valid URL with synthetic values.
  const synthetic = template.replace(PLACEHOLDER_RE, (_all, key: string) => {
    if (key === "uriPath") return "/example/file.ts";
    if (key === "fileUrl") return "file%3A%2F%2F%2Fexample%2Ffile.ts";
    if (key === "file") return "%2Fexample%2Ffile.ts";
    return "1";
  });
  try {
    const parsed = new URL(synthetic);
    if (parsed.protocol !== `${scheme}:`) {
      return err("config", `${label}.${variant} changed URI scheme during validation`);
    }
    if (parsed.username || parsed.password) {
      return err("config", `${label}.${variant} cannot contain URI credentials`);
    }
  } catch {
    return err("config", `${label}.${variant} is not a valid URI template`);
  }

  return ok(template);
}

function parseCommandSpec(value: unknown, platform: NodeJS.Platform, label: string): Result<CommandSpec> {
  if (!isPlainObject(value)) {
    return err("config", `${label} must be an object`);
  }
  const keyCheck = rejectUnknownKeys(value, ["executable", "args"], label);
  if (!keyCheck.ok) return keyCheck;

  const exe = validateExecutable(value.executable, platform, label);
  if (!exe.ok) return exe;

  if (!isPlainObject(value.args)) {
    return err("config", `${label}.args must be an object`);
  }
  const argsKeysCheck = rejectUnknownKeys(value.args, ["file", "line", "point", "range"], `${label}.args`);
  if (!argsKeysCheck.ok) return argsKeysCheck;

  const fileArgs = validateArgVariant(value.args.file, "file", `${label}.args`);
  if (!fileArgs.ok) return fileArgs;

  const lineArgs = value.args.line !== undefined ? validateArgVariant(value.args.line, "line", `${label}.args`) : undefined;
  if (lineArgs && !lineArgs.ok) return lineArgs;
  const pointArgs = value.args.point !== undefined ? validateArgVariant(value.args.point, "point", `${label}.args`) : undefined;
  if (pointArgs && !pointArgs.ok) return pointArgs;
  const rangeArgs = value.args.range !== undefined ? validateArgVariant(value.args.range, "range", `${label}.args`) : undefined;
  if (rangeArgs && !rangeArgs.ok) return rangeArgs;

  return ok({
    executable: exe.value,
    args: {
      file: fileArgs.value,
      ...(lineArgs?.ok ? { line: lineArgs.value } : {}),
      ...(pointArgs?.ok ? { point: pointArgs.value } : {}),
      ...(rangeArgs?.ok ? { range: rangeArgs.value } : {}),
    },
  });
}

function parseUriVariants(value: unknown, label: string): Result<Variants<string>> {
  if (!isPlainObject(value)) {
    return err("config", `${label} must be an object`);
  }
  const keyCheck = rejectUnknownKeys(value, ["file", "line", "point", "range"], label);
  if (!keyCheck.ok) return keyCheck;

  const fileUri = validateUriTemplate(value.file, "file", label);
  if (!fileUri.ok) return fileUri;

  const lineUri = value.line !== undefined ? validateUriTemplate(value.line, "line", label) : undefined;
  if (lineUri && !lineUri.ok) return lineUri;
  const pointUri = value.point !== undefined ? validateUriTemplate(value.point, "point", label) : undefined;
  if (pointUri && !pointUri.ok) return pointUri;
  const rangeUri = value.range !== undefined ? validateUriTemplate(value.range, "range", label) : undefined;
  if (rangeUri && !rangeUri.ok) return rangeUri;

  return ok({
    file: fileUri.value,
    ...(lineUri?.ok ? { line: lineUri.value } : {}),
    ...(pointUri?.ok ? { point: pointUri.value } : {}),
    ...(rangeUri?.ok ? { range: rangeUri.value } : {}),
  });
}

function parseEditorSpec(value: unknown, platform: NodeJS.Platform, label: string): Result<EditorSpec> {
  if (!isPlainObject(value)) {
    return err("config", `${label} must be an object`);
  }
  const keyCheck = rejectUnknownKeys(value, ["command", "uri", "preferUri"], label);
  if (!keyCheck.ok) return keyCheck;

  if (value.preferUri !== undefined && typeof value.preferUri !== "boolean") {
    return err("config", `${label}.preferUri must be a boolean`);
  }
  const command = value.command !== undefined ? parseCommandSpec(value.command, platform, `${label}.command`) : undefined;
  if (command && !command.ok) return command;
  const uri = value.uri !== undefined ? parseUriVariants(value.uri, `${label}.uri`) : undefined;
  if (uri && !uri.ok) return uri;

  if (!command && !uri) {
    return err("config", `${label} must define at least one of "command" or "uri"`);
  }

  return ok({
    ...(command?.ok ? { command: command.value } : {}),
    ...(uri?.ok ? { uri: uri.value } : {}),
    preferUri: value.preferUri ?? (command ? false : true),
  });
}

export function configPath(): string {
  return join(getAgentDir(), "file-opener.json");
}

export function defaultSettings(path: string, revision: number, present = false): Settings {
  return {
    defaultEditor: "system",
    associations: new Map<string, string>(),
    editors: new Map(BUILTIN_EDITOR_PRESETS),
    revision,
    present,
    configPath: path,
  };
}

export function parseConfig(value: unknown, platform: NodeJS.Platform): Result<ConfigV1> {
  if (!isPlainObject(value)) {
    return err("config", "Root config must be a JSON object");
  }
  const rootKeys = rejectUnknownKeys(value, ["version", "defaultEditor", "associations", "editors"], "config");
  if (!rootKeys.ok) return rootKeys;

  if (value.version !== CONFIG_VERSION) {
    return err("config", `Unsupported config version ${String(value.version)}; expected ${CONFIG_VERSION}`);
  }

  const editorsOut: Record<string, EditorSpec> = {};
  const knownEditorIds = new Set<string>(RESERVED_EDITOR_IDS);

  if (value.editors !== undefined) {
    if (!isPlainObject(value.editors)) {
      return err("config", "config.editors must be an object");
    }
    for (const [id, rawSpec] of Object.entries(value.editors)) {
      if (!EDITOR_ID_RE.test(id)) {
        return err("config", `Invalid editor id "${id}"`);
      }
      if (RESERVED_EDITOR_IDS.has(id)) {
        return err("config", `Editor id "${id}" is reserved`);
      }
      const parsed = parseEditorSpec(rawSpec, platform, `config.editors.${id}`);
      if (!parsed.ok) return parsed;
      editorsOut[id] = parsed.value;
      knownEditorIds.add(id);
    }
  }

  let defaultEditor: string | undefined;
  if (value.defaultEditor !== undefined) {
    if (typeof value.defaultEditor !== "string" || !knownEditorIds.has(value.defaultEditor)) {
      return err("config", `Unknown defaultEditor "${String(value.defaultEditor)}"`);
    }
    defaultEditor = value.defaultEditor;
  }

  const associationsOut: Record<string, string> = {};
  if (value.associations !== undefined) {
    if (!isPlainObject(value.associations)) {
      return err("config", "config.associations must be an object");
    }
    for (const [rawKey, target] of Object.entries(value.associations)) {
      const normalizedKey = rawKey.toLowerCase();
      if (!ASSOCIATION_KEY_RE.test(normalizedKey)) {
        return err("config", `Invalid association key "${rawKey}"`);
      }
      if (normalizedKey in associationsOut) {
        return err("config", `Duplicate case-folded association key "${normalizedKey}"`);
      }
      if (typeof target !== "string" || !knownEditorIds.has(target)) {
        return err("config", `Unknown editor "${String(target)}" for association "${rawKey}"`);
      }
      associationsOut[normalizedKey] = target;
    }
  }

  return ok({
    version: CONFIG_VERSION,
    ...(defaultEditor !== undefined ? { defaultEditor } : {}),
    ...(Object.keys(associationsOut).length > 0 ? { associations: associationsOut } : {}),
    ...(Object.keys(editorsOut).length > 0 ? { editors: editorsOut } : {}),
  });
}

export function compileSettings(config: ConfigV1, path: string, revision: number, present: boolean): Settings {
  const editors = new Map<string, EditorSpec>(BUILTIN_EDITOR_PRESETS);
  if (config.editors) {
    for (const [id, spec] of Object.entries(config.editors)) {
      editors.set(id, spec);
    }
  }
  const associations = new Map<string, string>();
  if (config.associations) {
    for (const [ext, target] of Object.entries(config.associations)) {
      associations.set(ext.toLowerCase(), target);
    }
  }
  return {
    defaultEditor: config.defaultEditor ?? "system",
    associations,
    editors,
    revision,
    present,
    configPath: path,
  };
}

export async function loadConfig(
  path: string,
  platform: NodeJS.Platform,
  revision: number,
): Promise<Result<Settings>> {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return ok(defaultSettings(path, revision, false));
    }
    return err("config", `Unable to access config file: ${code ?? "error"}`);
  }

  if (!info.isFile()) {
    return err("config", "Config path is not a regular file");
  }
  if (info.size > MAX_CONFIG_BYTES) {
    return err("config", `Config file exceeds ${MAX_CONFIG_BYTES} bytes`);
  }

  let rawText: string;
  try {
    rawText = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return err("config", `Unable to read config file: ${code ?? "error"}`);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return err("config", "Config file contains invalid JSON");
  }

  const validated = parseConfig(parsedJson, platform);
  if (!validated.ok) return validated;
  return ok(compileSettings(validated.value, path, revision, true));
}

/**
 * Extract candidate dot-suffixes from a basename from longest to shortest.
 * Example: `types.d.ts` -> `[".d.ts", ".ts"]`; `.gitignore` -> `[".gitignore"]`.
 */
export function extractSuffixes(filePath: string, platform: NodeJS.Platform = process.platform): readonly string[] {
  const name = (platform === "win32" ? win32.basename(filePath) : basename(filePath)).toLowerCase();
  if (!name) return [];
  const suffixes: string[] = [];
  for (let idx = 0; idx < name.length; idx++) {
    if (name.charCodeAt(idx) !== 0x2e) continue;
    // Skip trailing dot or leading dot if there are other dots only when matching dotfiles separately.
    const suffix = name.slice(idx);
    if (suffix.length > 1 && ASSOCIATION_KEY_RE.test(suffix)) {
      suffixes.push(suffix);
    }
  }
  return suffixes;
}

/**
 * Match a canonical real file path against user associations (longest suffix first),
 * then `defaultEditor`, then `"system"`.
 */
export function matchEditor(realPath: string, settings: Settings, platform: NodeJS.Platform = process.platform): EditorMatch {
  for (const suffix of extractSuffixes(realPath, platform)) {
    const hit = settings.associations.get(suffix);
    if (hit !== undefined) {
      if (hit === "system") return { id: "system", kind: "system" };
      const spec = settings.editors.get(hit);
      if (spec) return { id: hit, kind: "editor", editor: spec };
    }
  }
  if (settings.defaultEditor !== "system") {
    const spec = settings.editors.get(settings.defaultEditor);
    if (spec) return { id: settings.defaultEditor, kind: "editor", editor: spec };
  }
  return { id: "system", kind: "system" };
}

/** Verify whether a user-configured executable path is structurally safe for direct spawning. */
export function isSafeCommandExecutable(executable: string, allowBare: boolean, platform: NodeJS.Platform): boolean {
  if (!executable || CONTROL_CHAR_RE.test(executable)) return false;
  if (allowBare) {
    if (!/^[a-zA-Z0-9._-]+$/.test(executable)) return false;
    return !SHELL_INTERPRETER_BASENAMES.has(executable.toLowerCase());
  }
  return validateExecutable(executable, platform, "command").ok;
}
