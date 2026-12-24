import { pathToFileURL } from "node:url";
import { isSafeCommandExecutable, matchEditor } from "./config.js";
import {
  err,
  ok,
  type Activation,
  type CommandSpec,
  type EditorSpec,
  type FileInfo,
  type OpenPlan,
  type Place,
  type Reference,
  type Result,
  type Settings,
  type Variants,
} from "./model.js";

const MAX_OSC8_URL_LENGTH = 8192;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

type SelectedVariant<T> = {
  readonly value: T;
  /** Precision score achieved for the requested place: 0=file, 1=line, 2=point, 3=range. */
  readonly precision: 0 | 1 | 2 | 3;
  readonly vars: Readonly<Record<string, string>>;
};

function selectVariant<T>(variants: Variants<T>, place: Place | undefined): SelectedVariant<T> {
  if (!place) {
    return { value: variants.file, precision: 0, vars: {} };
  }
  switch (place.kind) {
    case "line":
      if (variants.line !== undefined) {
        return { value: variants.line, precision: 1, vars: { line: String(place.line) } };
      }
      if (variants.point !== undefined) {
        return { value: variants.point, precision: 1, vars: { line: String(place.line), column: "1" } };
      }
      return { value: variants.file, precision: 0, vars: {} };

    case "point":
      if (variants.point !== undefined) {
        return {
          value: variants.point,
          precision: 2,
          vars: { line: String(place.line), column: String(place.column) },
        };
      }
      if (variants.line !== undefined) {
        return { value: variants.line, precision: 1, vars: { line: String(place.line) } };
      }
      return { value: variants.file, precision: 0, vars: {} };

    case "range":
      if (variants.range !== undefined) {
        return {
          value: variants.range,
          precision: 3,
          vars: { line: String(place.line), endLine: String(place.endLine) },
        };
      }
      if (variants.line !== undefined) {
        return { value: variants.line, precision: 1, vars: { line: String(place.line) } };
      }
      if (variants.point !== undefined) {
        return { value: variants.point, precision: 1, vars: { line: String(place.line), column: "1" } };
      }
      return { value: variants.file, precision: 0, vars: {} };
  }
}

function toUriPath(realPath: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    const normalized = realPath.replaceAll("\\", "/");
    const withLeadingSlash = normalized.startsWith("/") ? normalized : `/${normalized}`;
    return withLeadingSlash
      .split("/")
      .map((seg, idx) => (idx === 1 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
      .join("/");
  }
  return pathToFileURL(realPath).pathname;
}

export function buildFileUrl(realPath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return `file://${toUriPath(realPath, "win32")}`;
  }
  return pathToFileURL(realPath).href;
}

export function buildUri(
  variants: Variants<string>,
  realPath: string,
  place: Place | undefined,
  platform: NodeJS.Platform = process.platform,
): Result<{ readonly url: string; readonly precision: 0 | 1 | 2 | 3 }> {
  const chosen = selectVariant(variants, place);
  const template = chosen.value;

  const expectedPrefix = /^([a-z][a-z0-9+.-]*):\/\/([^/?#{}]+)/i.exec(template);
  if (!expectedPrefix) {
    return err("config", "Invalid URI template prefix");
  }
  const expectedScheme = `${expectedPrefix[1]!.toLowerCase()}:`;

  const replacements: Record<string, string> = {
    ...chosen.vars,
    file: encodeURIComponent(realPath),
    fileUrl: encodeURIComponent(buildFileUrl(realPath, platform)),
    uriPath: toUriPath(realPath, platform),
  };

  // Single-pass replacement so braces in filenames are never expanded again.
  const expanded = template.replace(PLACEHOLDER_RE, (whole, key: string) => (
    key in replacements ? replacements[key]! : whole
  ));

  if (expanded.length > MAX_OSC8_URL_LENGTH || CONTROL_CHAR_RE.test(expanded) || /\s/.test(expanded)) {
    return err("unsupported", "Expanded URI exceeds safety limits");
  }

  try {
    const parsed = new URL(expanded);
    if (parsed.protocol !== expectedScheme || parsed.username || parsed.password) {
      return err("unsafe", "Expanded URI altered protocol or credentials");
    }
  } catch {
    return err("unsupported", "Expanded URI is malformed");
  }

  return ok({ url: expanded, precision: chosen.precision });
}

export function buildArgs(
  command: CommandSpec,
  realPath: string,
  place: Place | undefined,
  platform: NodeJS.Platform = process.platform,
): Result<{ readonly exe: string; readonly argv: readonly string[]; readonly precision: 0 | 1 | 2 | 3 }> {
  if (!isSafeCommandExecutable(command.executable, Boolean(command.allowBareExecutable), platform)) {
    return err("unsafe", `Disallowed command executable "${command.executable}"`);
  }

  const chosen = selectVariant(command.args, place);
  const replacements: Record<string, string> = {
    ...chosen.vars,
    file: realPath,
  };

  const argv: string[] = [];
  for (const argTemplate of chosen.value) {
    const expanded = argTemplate.replace(PLACEHOLDER_RE, (whole, key: string) => (
      key in replacements ? replacements[key]! : whole
    ));
    if (CONTROL_CHAR_RE.test(expanded)) {
      return err("unsafe", "Expanded argument contains control characters");
    }
    argv.push(expanded);
  }

  return ok({ exe: command.executable, argv, precision: chosen.precision });
}

function chooseEditorAction(
  editor: EditorSpec,
  realPath: string,
  place: Place | undefined,
  platform: NodeJS.Platform,
): Result<{ readonly action: Activation; readonly regularUrl?: string }> {
  const uriResult = editor.uri ? buildUri(editor.uri, realPath, place, platform) : undefined;
  const cmdResult = editor.command ? buildArgs(editor.command, realPath, place, platform) : undefined;

  const uriOk = uriResult?.ok ? uriResult.value : undefined;
  const cmdOk = cmdResult?.ok ? cmdResult.value : undefined;

  if (!uriOk && !cmdOk) {
    return err("unsupported", uriResult && !uriResult.ok ? uriResult.detail : (cmdResult && !cmdResult.ok ? cmdResult.detail : "Editor has no usable transport"));
  }

  const regularUrl = uriOk?.url;

  if (uriOk && cmdOk) {
    // Capability-aware transport selection: prefer whichever preserves higher location precision,
    // breaking ties with the editor's configured channel preference.
    if (cmdOk.precision > uriOk.precision) {
      return ok({ action: { kind: "exec", exe: cmdOk.exe, argv: cmdOk.argv }, regularUrl });
    }
    if (uriOk.precision > cmdOk.precision) {
      return ok({ action: { kind: "uri", url: uriOk.url }, regularUrl });
    }
    const preferUri = editor.preferUri ?? false;
    return preferUri
      ? ok({ action: { kind: "uri", url: uriOk.url }, regularUrl })
      : ok({ action: { kind: "exec", exe: cmdOk.exe, argv: cmdOk.argv }, regularUrl });
  }

  if (uriOk) {
    return ok({ action: { kind: "uri", url: uriOk.url }, regularUrl });
  }
  return ok({ action: { kind: "exec", exe: cmdOk!.exe, argv: cmdOk!.argv }, regularUrl: undefined });
}

/**
 * Create an immutable opening plan for a validated file target under the active settings.
 * Enforces the safety boundary: `editorOnly` files cannot open via `"system"`.
 */
export function createOpenPlan(
  ref: Reference,
  file: FileInfo,
  settings: Settings,
  platform: NodeJS.Platform = process.platform,
): Result<OpenPlan> {
  const matched = matchEditor(file.real, settings, platform);

  if (matched.kind === "system") {
    if (file.access !== "view") {
      return err("editorRequired", "Configure an explicit editor to open executable or script files");
    }
    const url = buildFileUrl(file.real, platform);
    if (url.length > MAX_OSC8_URL_LENGTH || CONTROL_CHAR_RE.test(url)) {
      return err("unsupported", "File URL exceeds safety limits");
    }
    return ok({
      ref,
      file,
      match: matched,
      revision: settings.revision,
      regularUrl: url,
      action: { kind: "uri", url },
    });
  }

  const chosen = chooseEditorAction(matched.editor, file.real, ref.place, platform);
  if (!chosen.ok) return chosen;

  return ok({
    ref,
    file,
    match: matched,
    revision: settings.revision,
    ...(chosen.value.regularUrl !== undefined ? { regularUrl: chosen.value.regularUrl } : {}),
    action: chosen.value.action,
  });
}
