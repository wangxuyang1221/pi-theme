import type { Component } from "@earendil-works/pi-tui";

import { fitToWidth, normalizeWidth } from "./layout.js";

export interface ResponsiveLinesOptions {
  linesAlreadyFit?: boolean;
}

export class ResponsiveLinesComponent implements Component {
  private renderer: (width: number) => string[] = () => [];
  private linesAlreadyFit = false;
  private rendererKey: string | undefined;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;

  setRenderer(
    renderer: (width: number) => string[],
    options: ResponsiveLinesOptions = {},
  ): void {
    this.renderer = renderer;
    this.linesAlreadyFit = options.linesAlreadyFit ?? false;
    this.rendererKey = undefined;
    this.invalidate();
  }

  /**
   * Update the renderer without invalidating cached lines when `key` and
   * `linesAlreadyFit` match the previous call. Returns true when invalidated.
   */
  setRendererIfChanged(
    key: string,
    renderer: (width: number) => string[],
    options: ResponsiveLinesOptions = {},
  ): boolean {
    const linesAlreadyFit = options.linesAlreadyFit ?? false;
    if (this.rendererKey === key && this.linesAlreadyFit === linesAlreadyFit) {
      this.renderer = renderer;
      return false;
    }
    this.renderer = renderer;
    this.linesAlreadyFit = linesAlreadyFit;
    this.rendererKey = key;
    this.invalidate();
    return true;
  }

  render(width: number): string[] {
    if (this.cachedLines !== undefined && this.cachedWidth === width) {
      return this.cachedLines;
    }
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0) return [];
    if (this.cachedLines !== undefined && this.cachedWidth === safeWidth) {
      return this.cachedLines;
    }

    this.cachedWidth = safeWidth;
    const lines = this.renderer(safeWidth);
    if (this.linesAlreadyFit) {
      this.cachedLines = lines;
    } else {
      const fitted = new Array<string>(lines.length);
      for (let i = 0; i < lines.length; i++) {
        fitted[i] = fitToWidth(lines[i]!, safeWidth);
      }
      this.cachedLines = fitted;
    }
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}
