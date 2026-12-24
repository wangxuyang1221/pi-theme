import { VERSION } from "@earendil-works/pi-coding-agent";
import { Markdown, type Component, type MarkdownTheme, type TUI } from "@earendil-works/pi-tui";
import { createLinkResolver, decorateBlock, type DecorationLinks } from "./decoration.js";
import { err, ok, type Dispose, type MarkdownToken, type Result } from "./model.js";

const SUPPORTED_HOST_MAJOR_MINOR = "1.11.";
const RAW_CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
const RAW_CONTROL_CHAR_GLOBAL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

const EMPTY_LINKS: DecorationLinks = {
  auto: new WeakMap(),
  local: new Map(),
};

const LEXER_THEME: MarkdownTheme = {
  heading: (s) => s,
  link: (s) => s,
  linkUrl: (s) => s,
  code: (s) => s,
  codeBlock: (s) => s,
  codeBlockBorder: (s) => s,
  quote: (s) => s,
  quoteBorder: (s) => s,
  hr: (s) => s,
  listBullet: (s) => s,
  bold: (s) => s,
  italic: (s) => s,
  strikethrough: (s) => s,
  underline: (s) => s,
};

export interface AssistantBodyUpdate {
  readonly md: Markdown;
  readonly original: string;
  readonly streaming: boolean;
  readonly hasControlChars: boolean;
}

export interface TranscriptPaintBridge {
  onSlotUpdate(body: AssistantBodyUpdate): void;
  getDecorationLinks(md: Markdown, displayedTokens: readonly MarkdownToken[]): DecorationLinks;
  onSlotDrop(md: Markdown): void;
  onInitialScanComplete(): void;
}

interface MarkdownInternal {
  text?: string;
  theme: MarkdownTheme;
  options?: { transform?: (markdown: string, availableWidth: number) => string };
  cachedTokens?: WeakRef<{ source: string; tokens: readonly MarkdownToken[] }>;
  renderBlock?: (
    block: unknown,
    token: MarkdownToken,
    nextTokenType: string | undefined,
    width: number,
    contentWidth: number,
  ) => void;
  invalidate(): void;
  render(width: number): string[];
}

interface MarkdownSlot {
  readonly kind?: string;
  readonly markdown?: Markdown;
}

interface AssistantMessageInternal {
  lastMessage?: {
    role?: string;
    content?: ReadonlyArray<{ type?: string; text?: string }>;
  };
  isStreaming?: boolean;
  markdownSlots?: readonly MarkdownSlot[];
  updateContent?: (message: unknown, isStreaming?: boolean) => void;
}

interface ContainerInternal {
  children?: Component[];
  addChild?: (child: Component) => void;
  removeChild?: (child: Component) => void;
  clear?: () => void;
}

export function isSupportedPiHostVersion(version: string = VERSION): boolean {
  return version.startsWith(SUPPORTED_HOST_MAJOR_MINOR);
}

export function containsUnsafeControlChars(text: string): boolean {
  return RAW_CONTROL_CHAR_RE.test(text);
}

export function sanitizeControlChars(text: string): string {
  return text.replace(RAW_CONTROL_CHAR_GLOBAL_RE, "\ufffd");
}

/**
 * Lex a raw Markdown string using Pi 1.11.0's own `Markdown` tokenizer with a no-op `renderBlock`
 * so tokenization matches Pi's exact CJK, GFM table, LaTeX, strikethrough, and fence rules without
 * syntax highlighting, link resolution, or terminal formatting overhead.
 */
export function lexBody(original: string): readonly MarkdownToken[] {
  if (!original || !original.trim()) return [];
  const md = new Markdown(original, 0, 0, LEXER_THEME) as unknown as MarkdownInternal;
  md.renderBlock = () => {};
  try {
    md.render(80);
    const tokens = md.cachedTokens?.deref()?.tokens;
    return Array.isArray(tokens) ? tokens : [];
  } catch {
    return [];
  }
}

function isMarkdownLike(value: unknown): value is Markdown {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<MarkdownInternal>;
  return (
    typeof candidate.render === "function"
    && typeof candidate.invalidate === "function"
    && typeof candidate.renderBlock === "function"
  );
}

function isAssistantComponent(child: unknown): child is AssistantMessageInternal {
  if (typeof child !== "object" || child === null) return false;
  const candidate = child as AssistantMessageInternal;
  if (typeof candidate.updateContent !== "function") return false;
  if (!Array.isArray(candidate.markdownSlots)) return false;
  if (candidate.lastMessage !== undefined && candidate.lastMessage?.role !== "assistant") {
    return false;
  }
  return true;
}

function isContainerLike(value: unknown): value is ContainerInternal {
  if (typeof value !== "object" || value === null) return false;
  const c = value as ContainerInternal;
  return (
    Array.isArray(c.children)
    && typeof c.addChild === "function"
    && typeof c.removeChild === "function"
    && typeof c.clear === "function"
  );
}

function patchMethod<T extends object, K extends keyof T>(
  target: T,
  key: K,
  wrapper: T[K],
): Dispose {
  const ownDesc = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, {
    value: wrapper,
    writable: true,
    enumerable: ownDesc ? ownDesc.enumerable : false,
    configurable: true,
  });
  return () => {
    const current = Object.getOwnPropertyDescriptor(target, key);
    if (!current || current.value !== wrapper) return;
    if (ownDesc) {
      Object.defineProperty(target, key, ownDesc);
    } else {
      delete target[key];
    }
  };
}

/**
 * Bind to a single `AssistantMessageComponent` instance (also exported for contract testing).
 */
export function bindAssistantComponent(
  component: unknown,
  paint: TranscriptPaintBridge,
): Dispose {
  if (!isAssistantComponent(component)) return () => {};
  const slotCleanups = new Map<Markdown, Dispose>();
  const slotControlSanitize = new Map<Markdown, boolean>();

  const dropSlot = (md: Markdown): void => {
    const cleanup = slotCleanups.get(md);
    if (cleanup) {
      slotCleanups.delete(md);
      slotControlSanitize.delete(md);
      cleanup();
      paint.onSlotDrop(md);
      try {
        (md as unknown as MarkdownInternal).invalidate();
      } catch {
        // Best-effort invalidation on teardown.
      }
    }
  };

  const ensureSlotBound = (md: Markdown): void => {
    if (slotCleanups.has(md)) return;
    const internal = md as unknown as MarkdownInternal;
    const origRenderBlock = internal.renderBlock;
    if (typeof origRenderBlock !== "function") return;

    const cleanups: Dispose[] = [];

    // Wrap options.transform on this instance to neutralize raw control chars in model text
    // before Markdown lexing (display-only, never mutates stored message content).
    if (internal.options) {
      const origTransform = internal.options.transform;
      const wrappedTransform = (markdown: string, availableWidth: number): string => {
        const input = slotControlSanitize.get(md) ? sanitizeControlChars(markdown) : markdown;
        return origTransform ? origTransform(input, availableWidth) : input;
      };
      cleanups.push(patchMethod(internal.options, "transform", wrappedTransform));
    }

    const wrappedRenderBlock: NonNullable<MarkdownInternal["renderBlock"]> = function (
      this: MarkdownInternal,
      block,
      token,
      nextTokenType,
      width,
      contentWidth,
    ) {
      const displayedTokens = this.cachedTokens?.deref()?.tokens;
      const links = displayedTokens ? paint.getDecorationLinks(md, displayedTokens) : EMPTY_LINKS;
      const prevTheme = this.theme;
      const decoratedToken = decorateBlock(token, links);
      this.theme = {
        ...prevTheme,
        resolveLink: createLinkResolver(links, prevTheme.resolveLink),
      };
      try {
        return origRenderBlock.call(this, block, decoratedToken, nextTokenType, width, contentWidth);
      } finally {
        this.theme = prevTheme;
      }
    };

    cleanups.push(patchMethod(internal, "renderBlock", wrappedRenderBlock));
    slotCleanups.set(md, () => {
      for (let i = cleanups.length - 1; i >= 0; i--) {
        cleanups[i]!();
      }
    });
  };

  const syncFromComponent = (): void => {
    const message = component.lastMessage;
    if (!message || message.role !== "assistant" || !Array.isArray(message.content)) {
      return;
    }

    const streaming = Boolean(component.isStreaming);
    const textBlocks: string[] = [];
    for (const part of message.content) {
      if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
        textBlocks.push(part.text);
      }
    }

    const textSlots = (component.markdownSlots ?? []).filter(
      (slot): slot is { kind: "text"; markdown: Markdown } =>
        slot?.kind === "text" && isMarkdownLike(slot.markdown),
    );

    const activeSet = new Set<Markdown>(textSlots.map((s) => s.markdown));
    for (const existing of [...slotCleanups.keys()]) {
      if (!activeSet.has(existing)) {
        dropSlot(existing);
      }
    }

    const count = Math.min(textBlocks.length, textSlots.length);
    for (let i = 0; i < count; i++) {
      const original = textBlocks[i]!;
      const md = textSlots[i]!.markdown;
      const mdText = (md as unknown as MarkdownInternal).text;
      if (mdText !== original.trim()) continue;

      const hasControlChars = containsUnsafeControlChars(original);
      slotControlSanitize.set(md, hasControlChars);
      ensureSlotBound(md);
      paint.onSlotUpdate({ md, original, streaming, hasControlChars });
    }
  };

  const origUpdateContent = component.updateContent!;
  const wrappedUpdateContent = function (this: AssistantMessageInternal, message: unknown, isStreaming?: boolean) {
    origUpdateContent.call(this, message, isStreaming);
    if (this.lastMessage?.role === "assistant") {
      syncFromComponent();
    }
  };

  const restoreUpdate = patchMethod(component, "updateContent", wrappedUpdateContent);
  syncFromComponent();

  return () => {
    restoreUpdate();
    for (const md of [...slotCleanups.keys()]) {
      dropSlot(md);
    }
  };
}

/**
 * Locate Pi 1.11.0's `chatContainer` (`tui.children[0].children[2]`) and attach per-instance
 * assistant transcript hooks without modifying any global prototypes.
 */
export function mountTranscript(
  tui: TUI,
  paint: TranscriptPaintBridge,
  hostVersion: string = VERSION,
): Result<Dispose> {
  if (!isSupportedPiHostVersion(hostVersion)) {
    return err("unsupported", `Unsupported Pi host version ${hostVersion}; expected 1.11.x`);
  }

  const root = tui as unknown as ContainerInternal;
  const documentContainer = Array.isArray(root.children) ? root.children[0] : undefined;
  if (!isContainerLike(documentContainer)) {
    return err("unsupported", "Unable to locate Pi document container");
  }
  const chatContainer = documentContainer.children![2];
  if (!isContainerLike(chatContainer)) {
    return err("unsupported", "Unable to locate Pi chat container");
  }

  const boundAssistants = new Map<Component, Dispose>();

  const attachChild = (child: Component): void => {
    if (boundAssistants.has(child)) return;
    if (!isAssistantComponent(child)) return;
    boundAssistants.set(child, bindAssistantComponent(child, paint));
  };

  const detachChild = (child: Component): void => {
    const cleanup = boundAssistants.get(child);
    if (!cleanup) return;
    boundAssistants.delete(child);
    cleanup();
  };

  const detachAll = (): void => {
    for (const cleanup of boundAssistants.values()) {
      cleanup();
    }
    boundAssistants.clear();
  };

  const origAddChild = chatContainer.addChild!;
  const origRemoveChild = chatContainer.removeChild!;
  const origClear = chatContainer.clear!;

  const restoreAdd = patchMethod(chatContainer, "addChild", function (this: ContainerInternal, child: Component) {
    origAddChild.call(this, child);
    attachChild(child);
  });

  const restoreRemove = patchMethod(chatContainer, "removeChild", function (this: ContainerInternal, child: Component) {
    detachChild(child);
    origRemoveChild.call(this, child);
  });

  const restoreClear = patchMethod(chatContainer, "clear", function (this: ContainerInternal) {
    detachAll();
    origClear.call(this);
  });

  for (const child of chatContainer.children!) {
    attachChild(child);
  }
  paint.onInitialScanComplete();

  return ok(() => {
    restoreAdd();
    restoreRemove();
    restoreClear();
    detachAll();
  });
}
