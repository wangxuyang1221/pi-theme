import type { KeybindingsManager, keyText } from "@earendil-works/pi-coding-agent";

export type KeybindingAction = Parameters<typeof keyText>[0];
export type KeybindingsSource = Pick<KeybindingsManager, "getKeys">;

export interface FormatKeyOptions {
  /** Render a standalone "escape" binding as "esc" for compact inline hints. */
  shortEscape?: boolean;
}

export interface HostKeybindingHints {
  keyText(keybinding: KeybindingAction): string;
  keyHint(keybinding: KeybindingAction, description: string): string;
}

function formatSingleCombo(combo: string, shortEscape: boolean): string {
  const normalized = String(combo);
  if (
    shortEscape
    && (normalized === "escape" || (normalized.length === 6 && normalized.toLowerCase() === "escape"))
  ) {
    return "esc";
  }
  if (process.platform !== "darwin") return normalized;
  // Fast skip when combo cannot contain an "alt" modifier segment (case-insensitive).
  if (normalized.indexOf("a") === -1 && normalized.indexOf("A") === -1) return normalized;
  const parts = normalized.split("+");
  let changed = false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.length === 3 && part.toLowerCase() === "alt") {
      parts[i] = "option";
      changed = true;
    }
  }
  return changed ? parts.join("+") : normalized;
}

/** Format keybinding chords in order, normalizing Darwin alt modifier and optional short Escape. */
export function formatKeyBindings(keys: readonly string[], options: FormatKeyOptions = {}): string {
  const len = keys.length;
  if (len === 0) return "";
  const shortEscape = Boolean(options.shortEscape);
  if (len === 1) return formatSingleCombo(keys[0]!, shortEscape);
  let out = formatSingleCombo(keys[0]!, shortEscape);
  for (let i = 1; i < len; i++) {
    out += `/${formatSingleCombo(keys[i]!, shortEscape)}`;
  }
  return out;
}

/** Resolve one keybinding from the active host manager, preserving explicit unbinding ([]). */
export function bindingText(
  keys: KeybindingsSource | undefined,
  keybinding: KeybindingAction,
  options?: FormatKeyOptions,
): string {
  if (keys) return formatKeyBindings(keys.getKeys(keybinding), options);
  return keybinding === "app.tools.expand" ? "ctrl+o" : "";
}

/** Resolve key text directly without allocating a `HostKeybindingHints` wrapper or `.bind()` closures. */
export function resolveKeyText(
  context: Partial<HostKeybindingHints>,
  keys: KeybindingsSource | undefined,
  action: KeybindingAction,
): string {
  return context.keyText ? context.keyText(action) : bindingText(keys, action);
}

/** Resolve a formatted key hint directly without allocating a `HostKeybindingHints` wrapper. */
export function resolveKeyHint(
  context: Partial<HostKeybindingHints>,
  keys: KeybindingsSource | undefined,
  action: KeybindingAction,
  description: string,
): string {
  if (context.keyHint) return context.keyHint(action, description);
  const label = resolveKeyText(context, keys, action);
  return label ? `${label} ${description}` : "";
}

/** Use the active host's helpers, or the keybindings supplied by its UI. */
export function hostKeybindingHints(
  context: Partial<HostKeybindingHints>,
  keys?: KeybindingsSource,
): HostKeybindingHints {
  return {
    keyText: (key: KeybindingAction) => resolveKeyText(context, keys, key),
    keyHint: (key: KeybindingAction, description: string) => resolveKeyHint(context, keys, key, description),
  };
}
