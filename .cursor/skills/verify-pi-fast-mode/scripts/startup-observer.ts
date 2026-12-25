import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Load before Fast Mode in the observed case only. Never read or record credentials.
export default function observeStartup(pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    appendFileSync(join(process.env.AUDIT_ROOT!, "events.jsonl"), JSON.stringify({
      type: "session_start", elapsedMs: performance.now(), provider: ctx.model?.provider, model: ctx.model?.id,
    }) + "\n");
  });
}
