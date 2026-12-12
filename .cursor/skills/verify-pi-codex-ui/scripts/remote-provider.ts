import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type ClassifierModel } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface Plan {
  calls: Array<{ name: string; arguments: Parameters<typeof fauxToolCall>[1] }>;
  reply: string;
  pending?: string[];
}

export default function (pi: ExtensionAPI) {
  const root = process.env.AUDIT_ROOT!;
  const record = (type: string, data: unknown) =>
    appendFileSync(join(root, "events.jsonl"), JSON.stringify({ type, data }) + "\n");
  const faux = fauxProvider({
    api: "remote-verification-faux",
    tokensPerSecond: 800,
    models: [{ id: "remote-proof" }],
  });
  let nextId = 0;
  let requestLabel = "";
  // The driver releases each connection only after observing Pi's pending row in the PTY.
  async function waitForGate(name: string) {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (existsSync(join(root, "workspace", `release-${name}`))) return;
      await delay(50);
    }
    throw new Error(`Verification did not release ${name}`);
  }
  async function connect(name: string) {
    if (name === "slow" || name === "idle") return new Promise<never>(() => {});
    await waitForGate(name);
    if (name === "lost") throw new Error("refused token=FIXTURE-CONNECTION-VALUE");
    pi.registerTool({
      name: `${name}__search`,
      namespace: { name },
      exposure: "codemode",
      label: "Late search",
      description: "Search once the verification namespace connects",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      async execute() {
        await waitForGate("child");
        return { content: [{ type: "text", text: "LATE-TOOL-OK" }], details: undefined };
      },
    });
  }
  faux.setResponses(Array.from({ length: 100 }, () => context => {
    const plan: Plan = JSON.parse(readFileSync(join(root, "plan.json"), "utf8"));
    const last = context.messages.at(-1);
    if (last?.role === "user" && plan.calls.length) {
      requestLabel = plan.reply;
      for (const name of plan.pending ?? []) pi.registerPendingNamespace({ name }, connect(name));
      const calls = plan.calls.map(call => fauxToolCall(call.name, call.arguments, { id: `remote-proof-${process.pid}-${++nextId}` }));
      return fauxAssistantMessage(calls, { stopReason: "toolUse" });
    }
    return fauxAssistantMessage(plan.reply);
  }));
  const classifier: ClassifierModel<"remote-verification-classifier"> = {
    type: "classifier", id: "cost-proof", name: "Cost proof", api: "remote-verification-classifier",
    provider: faux.provider.id, baseUrl: faux.getModel().baseUrl, input: ["text"], contextWindow: 1024,
    cost: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
  };
  pi.registerProvider({
    ...faux.provider,
    getAllModels: () => [...faux.models, classifier],
    async classify(model) {
      return {
        api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
        answers: { ok: { type: "bool", probability: 1 } },
        usage: { input: 170, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 180,
          cost: { input: 0.0017, output: 0.0001, cacheRead: 0, cacheWrite: 0, total: 0.0018 } },
      };
    },
  });
  pi.registerMcpServer("proof", {
    command: process.execPath,
    args: [join(dirname(fileURLToPath(import.meta.url)), "remote-stdio.mjs"), join(root, "workspace")],
    exposure: "direct",
    toolExposure: { deferred_marker: "deferred" },
    timeout: 8,
  });
  pi.registerTool({
    name: "verify_passthrough",
    label: "Passthrough verification",
    description: "Check whether an unrelated extension still owns its tool renderer",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { content: [{ type: "text", text: "PASSTHROUGH-DONE" }], details: undefined };
    },
    renderCall() {
      return { render: () => ["EXTENSION-OWNS-THIS-HEADER"], invalidate() {} };
    },
  });
  // The PTY driver uses this fixture when native PowerShell is unavailable.
  if (process.env.VERIFY_FAUX_POWERSHELL === "1") {
    pi.registerTool({
      name: "powershell",
      label: "PowerShell verification fixture",
      description: "Supply a deterministic PowerShell-shaped result for rendering",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      async execute() {
        return { content: [{ type: "text", text: "NESTED-POWERSHELL-BODY" }], details: undefined };
      },
    });
  }
  pi.on("session_start", (event, ctx) => {
    if (ctx.hasUI) record("themes", ctx.ui.getAllThemes().filter(theme => theme.path));
    record(event.type, event);
  });
  pi.on("tool_execution_start", event => {
    record(event.type, event);
    if (event.toolName === "codemode") {
      const tool = pi.getAllTools().find(entry => entry.name === "codemode");
      record("codemode_reach", { id: event.toolCallId, tools: tool?.reachesTools?.(event.args) });
    }
  });
  pi.on("tool_execution_update", event => record(event.type, event));
  pi.on("tool_execution_end", event => record(event.type, event));
  pi.on("agent_settled", event => record(event.type, { ...event, requestLabel }));
  let savedLeaf: string | null = null;
  pi.registerCommand("verify-branch", {
    description: "Navigate the real session tree to before the first tool call and back",
    async handler(args, ctx) {
      if (args === "cut") {
        savedLeaf = ctx.sessionManager.getLeafId();
        const target = ctx.sessionManager.getBranch().find(entry => entry.type === "message" && entry.message.role === "user");
        if (!target) throw new Error("Verification branch has no user message");
        await ctx.navigateTree(target.id, { summarize: false });
        ctx.ui.notify("BRANCH-CUT", "info");
      } else if (args === "back" && savedLeaf) {
        await ctx.navigateTree(savedLeaf, { summarize: false });
        ctx.ui.notify("BRANCH-BACK", "info");
      }
    },
  });
}
