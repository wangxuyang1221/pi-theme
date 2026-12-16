import type { ContextUsage, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import type { ActiveServiceTier, SpeedIconStyle } from "./service-tier.js";

export interface HeaderOptions {
  version: string;
  cwd: string;
  home?: string;
  userName?: string;
  getModelId: () => string | undefined;
  getThinkingLevel: () => string;
  getBranch?: () => string | null;
  getKeybindings?: () => Pick<KeybindingsManager, "getKeys"> | undefined;
  getTheme: () => Theme;
}

/** Per-frame geometry of the composer text rows, published by the editor for sibling chrome. */
export interface ComposerLayout {
  /** Total editor width the layout was measured at. */
  readonly width: number;
  /** Rightmost occupied column (exclusive) of the last visible text row. */
  readonly lastRowEnd: number;
  readonly empty: boolean;
}

export interface FooterOptions {
  getRate?: () => string | undefined;
  cwd: string;
  home?: string;
  getModelId: () => string | undefined;
  getThinkingLevel: () => string;
  getContextUsage: () => Pick<ContextUsage, "percent"> | undefined;
  getBranch: () => string | null;
  getExtensionStatuses: () => ReadonlyMap<string, string>;
  getSpeed?: () => { tier: ActiveServiceTier; iconStyle: SpeedIconStyle } | undefined;
  isBashMode?: () => boolean;
  getComposerLayout?: () => ComposerLayout | undefined;
  getKeybindings?: () => Pick<KeybindingsManager, "getKeys"> | undefined;
  getTheme: () => Theme;
}
