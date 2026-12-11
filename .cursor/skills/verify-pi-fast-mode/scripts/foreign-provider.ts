import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function registerForeignProvider(pi: ExtensionAPI) {
  const native = openaiCodexProvider();
  const foreign: typeof native = {
    ...native,
    streamSimple(model, context, options) {
      appendFileSync(join(process.env.AUDIT_ROOT!, "events.jsonl"), JSON.stringify({
        type: "foreign_provider_request", elapsedMs: performance.now(), model: model.id,
      }) + "\n");
      return native.streamSimple(model, context, options);
    },
  };
  pi.registerProvider(foreign);
}
