import {
  sessionEntryToContextMessages,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type KeybindingsManager,
  type ToolDefinition,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { registerCodemodeUi } from "./codemode.js";
import type { NestedExtraRenderer, ToolPresentationSkin } from "./mcp-tool-preview.js";
import { registerRemoteToolRenderers } from "./mcp-tool-renderers.js";
import { registerTools, type ToolFactories, type ToolLayout, type ToolRenderServices } from "./native-tools.js";
import { ToolRenderCache } from "./render-cache.js";
import { copyLastReply } from "./reply-copy.js";

export interface DeferredProfileSpec {
  tools: ToolLayout;
  toolPresentation?: ToolPresentationSkin;
  createNestedExtraRenderers?(getKeys: () => Pick<KeybindingsManager, "getKeys"> | undefined): ReadonlyMap<string, NestedExtraRenderer>;
  transformMarkdown: Parameters<ExtensionAPI["registerMarkdownTransformer"]>[0];
  registerToolRenderers?(pi: ExtensionAPI, getKeys: () => KeybindingsManager | undefined): void;
}

export interface DeferredProfileOptions {
  toolFactories?: ToolFactories;
  getExecutionOptions?: ToolRenderServices["getExecutionOptions"];
}

type ToolRendererResolver = Parameters<NonNullable<ExtensionAPI["registerToolRenderer"]>>[0];
type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;
type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;

export interface ActivatedDeferredProfile {
  readonly tools: ReadonlyMap<string, ToolDefinition>;
  resolveToolRenderer(toolName: string, next: () => ToolRenderers | undefined): ToolRenderers | undefined;
  runCommand(name: string, args: string, ctx: ExtensionCommandContext): Promise<void> | void;
  emit(eventName: string, event: unknown, ctx: ExtensionContext): void;
  readonly transformMarkdown: Parameters<ExtensionAPI["registerMarkdownTransformer"]>[0];
  copyLastReply(ctx: ExtensionContext): Promise<void>;
}

/**
 * Activate non-first-screen tool definitions, renderers, codemode store, markdown transformer,
 * and reply-copy helpers on first demand while preserving Pi's exact FIFO resolver order.
 */
export function activateDeferredProfile(
  pi: ExtensionAPI,
  spec: DeferredProfileSpec,
  options: DeferredProfileOptions,
  getCurrentKeybindings: () => KeybindingsManager | undefined,
): ActivatedDeferredProfile {
  const registeredTools = new Map<string, ToolDefinition>();
  const rendererResolvers: ToolRendererResolver[] = [];
  const commands = new Map<string, CommandHandler>();
  const listeners = new Map<string, EventHandler[]>();

  const addListener = (eventName: string, handler: EventHandler): void => {
    let list = listeners.get(eventName);
    if (!list) {
      list = [];
      listeners.set(eventName, list);
    }
    list.push(handler);
  };

  const proxyPi = new Proxy(pi, {
    get(target, prop, receiver) {
      if (prop === "registerTool") {
        return (definition: ToolDefinition) => {
          registeredTools.set(definition.name, definition);
        };
      }
      if (prop === "registerToolRenderer") {
        if (typeof target.registerToolRenderer !== "function") return undefined;
        return (resolver: ToolRendererResolver) => {
          rendererResolvers.push(resolver);
        };
      }
      if (prop === "registerCommand") {
        return (name: string, command: { handler: CommandHandler }) => {
          commands.set(name, command.handler);
        };
      }
      if (prop === "on") {
        return (eventName: string, handler: EventHandler) => {
          addListener(eventName, handler);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const contextSnapshots = new WeakMap<
    object,
    { manager: unknown; messages: Array<{ role: string; content?: unknown; toolCallId?: string; toolName?: string; isError?: boolean }> }
  >();
  const readContextMessages = (event: unknown, ctx: ExtensionContext) => {
    const manager = ctx.sessionManager;
    if (event && typeof event === "object") {
      const cached = contextSnapshots.get(event);
      if (cached && cached.manager === manager) return cached.messages;
    }
    const messages: Array<{ role: string; content?: unknown; toolCallId?: string; toolName?: string; isError?: boolean }> = [];
    for (const entry of manager.buildContextEntries()) {
      for (const message of sessionEntryToContextMessages(entry)) {
        messages.push(message as unknown as { role: string; content?: unknown; toolCallId?: string; toolName?: string; isError?: boolean });
      }
    }
    if (event && typeof event === "object") {
      contextSnapshots.set(event, { manager, messages });
    }
    return messages;
  };

  const renderCache = new ToolRenderCache();
  const clearRenderCache = (): void => {
    renderCache.clear();
  };
  addListener("session_start", clearRenderCache);
  addListener("session_tree", clearRenderCache);
  addListener("session_compact", clearRenderCache);
  addListener("session_shutdown", clearRenderCache);

  const nativeRenderers = registerTools(spec.tools, proxyPi, options.toolFactories, {
    getExecutionOptions: options.getExecutionOptions,
    getKeybindings: getCurrentKeybindings,
    renderCache,
    readContextMessages,
  });

  if (spec.toolPresentation) {
    registerRemoteToolRenderers(proxyPi, spec.toolPresentation, {
      getKeybindings: getCurrentKeybindings,
      renderCache,
      readContextMessages,
    });
  }

  registerCodemodeUi(proxyPi, {
    nativeRenderers,
    layout: spec.tools,
    skin: spec.toolPresentation,
    nestedExtraRenderers: spec.createNestedExtraRenderers?.(getCurrentKeybindings),
    getKeybindings: getCurrentKeybindings,
    readContextMessages,
  });

  spec.registerToolRenderers?.(proxyPi, getCurrentKeybindings);

  return {
    tools: registeredTools,
    resolveToolRenderer(toolName, next) {
      const resolveAt = (index: number): ToolRenderers | undefined => (
        index < rendererResolvers.length
          ? rendererResolvers[index]!(toolName, () => resolveAt(index + 1))
          : next()
      );
      return resolveAt(0);
    },
    runCommand(name, args, ctx) {
      return commands.get(name)?.(args, ctx);
    },
    emit(eventName, event, ctx) {
      const list = listeners.get(eventName);
      if (!list) return;
      for (const handler of list) {
        handler(event, ctx);
      }
    },
    transformMarkdown: spec.transformMarkdown,
    copyLastReply,
  };
}
