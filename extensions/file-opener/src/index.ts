import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  FILE_OPENER_PROBE_EVENT,
  FILE_OPENER_PROTOCOL,
  FILE_OPENER_VERSION,
  type FileOpenerOwnerHandle,
  type FileOpenerProbePayload,
} from "./model.js";
import { FileOpenerRuntime, type RuntimeDeps } from "./runtime.js";

export type FileOpenerExtensionOptions = RuntimeDeps;

/**
 * Create a standalone `file-opener` Pi extension factory with optional dependency injection for tests.
 */
export function createFileOpenerExtension(options: FileOpenerExtensionOptions = {}) {
  return function fileOpenerExtension(pi: ExtensionAPI): void {
    // Synchronous owner election on Pi's event bus so duplicate installs stay silent and idle.
    const probe: FileOpenerProbePayload = { protocol: FILE_OPENER_PROTOCOL };
    pi.events.emit(FILE_OPENER_PROBE_EVENT, probe);
    if (probe.owner) {
      let warned = false;
      pi.on("session_start", (_event, ctx) => {
        if (!warned && ctx.hasUI) {
          warned = true;
          ctx.ui.notify(
            `Duplicate file-opener extension detected (active v${probe.owner!.version}); second instance staying idle.`,
            "warning",
          );
        }
      });
      return;
    }

    const owner: FileOpenerOwnerHandle = {
      protocol: FILE_OPENER_PROTOCOL,
      version: FILE_OPENER_VERSION,
    };

    pi.events.on(FILE_OPENER_PROBE_EVENT, (payload) => {
      const incoming = payload as FileOpenerProbePayload | undefined;
      if (incoming && incoming.protocol === FILE_OPENER_PROTOCOL && !incoming.owner) {
        incoming.owner = owner;
      }
    });

    const runtime = new FileOpenerRuntime(options);
    const toolArgsByCallId = new Map<string, unknown>();

    pi.on("session_start", (_event, ctx) => {
      toolArgsByCallId.clear();
      runtime.startSession(ctx);
    });

    pi.on("session_tree", (_event, ctx) => {
      runtime.onTreeOrCompact(ctx);
    });

    pi.on("session_compact", (_event, ctx) => {
      runtime.onTreeOrCompact(ctx);
    });

    pi.on("tool_execution_start", (event) => {
      toolArgsByCallId.set(event.toolCallId, event.args);
    });

    pi.on("tool_execution_end", (event) => {
      const args = toolArgsByCallId.get(event.toolCallId);
      toolArgsByCallId.delete(event.toolCallId);
      runtime.onToolExecutionEnd(event.toolName, args);
    });

    pi.on("session_shutdown", () => {
      toolArgsByCallId.clear();
      runtime.shutdown();
    });

    pi.registerCommand("open", {
      description: "Open a local file reference from the latest reply (/open [config|status|reload])",
      handler: async (args, ctx) => {
        await runtime.handleOpenCommand(args, ctx);
      },
    });
  };
}

export default createFileOpenerExtension();
