import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type ContextSource = Pick<ExtensionContext, "sessionManager" | "model" | "getContextUsage">;

/** Reuse append-only context between frames; virtual routing keeps the live getter. */
export function createContextUsageReader(ctx: ContextSource): ExtensionContext["getContextUsage"] {
  let hasPrevious = false;
  let prevManager: unknown;
  let prevLeaf: unknown;
  let prevModel: unknown;
  let prevContextWindow: unknown;
  let value: ReturnType<ExtensionContext["getContextUsage"]>;
  return () => {
    const manager = ctx.sessionManager;
    const model = ctx.model;
    // Virtual model limits also depend on live agent messages, beyond the persisted branch.
    if (!model || model.api === "pi-virtual" || typeof manager.getLeafEntry !== "function") {
      return ctx.getContextUsage();
    }
    const leaf = manager.getLeafEntry();
    const contextWindow = model.contextWindow;
    if (
      !hasPrevious
      || manager !== prevManager
      || leaf !== prevLeaf
      || model !== prevModel
      || contextWindow !== prevContextWindow
    ) {
      value = ctx.getContextUsage();
      hasPrevious = true;
      prevManager = manager;
      prevLeaf = leaf;
      prevModel = model;
      prevContextWindow = contextWindow;
    }
    return value;
  };
}
