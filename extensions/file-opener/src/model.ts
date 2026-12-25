/**
 * Immutable domain types for `file-opener`.
 * All line and column numbers are 1-based positive integers.
 * Text offsets are UTF-16 half-open intervals `[start, end)`.
 */

export const FILE_OPENER_PROTOCOL = 1 as const;
export const FILE_OPENER_PROBE_EVENT = "file-opener:probe:v1";
export const FILE_OPENER_VERSION = "0.1.0";

export interface FileOpenerOwnerHandle {
  readonly protocol: typeof FILE_OPENER_PROTOCOL;
  readonly version: string;
}

export interface FileOpenerProbePayload {
  readonly protocol: typeof FILE_OPENER_PROTOCOL;
  owner?: FileOpenerOwnerHandle;
}

export type Place =
  | { readonly kind: "line"; readonly line: number }
  | { readonly kind: "point"; readonly line: number; readonly column: number }
  | { readonly kind: "range"; readonly line: number; readonly endLine: number };

export type Origin = "plain" | "code" | "link";

export interface Reference {
  readonly origin: Origin;
  readonly raw: string;
  readonly path: string;
  readonly place?: Place;
}

/** Minimal structural shape of a Pi Markdown AST token. */
export interface MarkdownToken {
  readonly type: string;
  readonly raw?: string;
  readonly text?: string;
  readonly href?: string;
  readonly title?: string | null;
  readonly tokens?: readonly MarkdownToken[];
  readonly items?: readonly MarkdownListItemToken[];
  readonly header?: readonly MarkdownTableCellToken[];
  readonly rows?: readonly (readonly MarkdownTableCellToken[])[];
  readonly [key: string]: unknown;
}

export interface MarkdownListItemToken {
  readonly raw?: string;
  readonly text?: string;
  readonly tokens?: readonly MarkdownToken[];
  readonly [key: string]: unknown;
}

export interface MarkdownTableCellToken {
  readonly text?: string;
  readonly tokens?: readonly MarkdownToken[];
  readonly [key: string]: unknown;
}

export interface Hit {
  readonly leaf: MarkdownToken;
  readonly start: number;
  readonly end: number;
  readonly ref: Reference;
}

export interface Scope {
  readonly cwd: string;
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly pathExt: readonly string[];
}

export interface FileId {
  readonly dev: bigint;
  readonly ino: bigint;
  /** Opening a document can update its last-used metadata and ctime without changing its contents. */
  readonly mtimeNs: bigint;
  readonly size: bigint;
}

export type FileAccess = "view" | "editorOnly";

export interface FileInfo {
  readonly absolute: string;
  readonly real: string;
  readonly id: FileId;
  readonly access: FileAccess;
}

export type Failure =
  | "syntax"
  | "missing"
  | "notFile"
  | "unsafe"
  | "unreadable"
  | "editorRequired"
  | "config"
  | "unsupported"
  | "changed"
  | "stale"
  | "launch";

export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: Failure; readonly detail?: string };

export type Dispose = () => void;

export interface Variants<T> {
  readonly file: T;
  readonly line?: T;
  readonly point?: T;
  readonly range?: T;
}

export interface CommandSpec {
  readonly executable: string;
  readonly args: Variants<readonly string[]>;
  /** Built-in CLI presets may reference bare binary names resolved from PATH. */
  readonly allowBareExecutable?: boolean;
}

export interface EditorSpec {
  readonly command?: CommandSpec;
  readonly uri?: Variants<string>;
  readonly preferUri?: boolean;
}

export interface ConfigV1 {
  readonly version: 1;
  readonly defaultEditor?: string;
  readonly associations?: Readonly<Record<string, string>>;
  readonly editors?: Readonly<Record<string, EditorSpec>>;
}

export interface Settings {
  readonly defaultEditor: string;
  readonly associations: ReadonlyMap<string, string>;
  readonly editors: ReadonlyMap<string, EditorSpec>;
  readonly revision: number;
  readonly present: boolean;
  readonly configPath: string;
}

export type EditorMatch =
  | { readonly id: "system"; readonly kind: "system" }
  | { readonly id: string; readonly kind: "editor"; readonly editor: EditorSpec };

export type Activation =
  | { readonly kind: "uri"; readonly url: string }
  | { readonly kind: "exec"; readonly exe: string; readonly argv: readonly string[] };

export interface OpenPlan {
  readonly ref: Reference;
  readonly file: FileInfo;
  readonly match: EditorMatch;
  readonly revision: number;
  /** Direct OSC 8 URL usable in regular screen (`TuiMainScreen`), if any. */
  readonly regularUrl?: string;
  /** Action executed by Pi in fullscreen clicks and `/open`. */
  readonly action: Activation;
}

export interface Invocation {
  readonly exe: string;
  readonly argv: readonly string[];
  readonly cwd: string;
}

export type RunInvocation = (call: Invocation) => Promise<Result<void>>;

export function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

export function err<T = never>(reason: Failure, detail?: string): Result<T> {
  return detail === undefined ? { ok: false, reason } : { ok: false, reason, detail };
}

export function placeKey(place: Place | undefined): string {
  if (!place) return "";
  switch (place.kind) {
    case "line":
      return `L:${place.line}`;
    case "point":
      return `P:${place.line}:${place.column}`;
    case "range":
      return `R:${place.line}-${place.endLine}`;
  }
}

export function formatPlaceSuffix(place: Place | undefined): string {
  if (!place) return "";
  switch (place.kind) {
    case "line":
      return `:${place.line}`;
    case "point":
      return `:${place.line}:${place.column}`;
    case "range":
      return `:${place.line}-${place.endLine}`;
  }
}
