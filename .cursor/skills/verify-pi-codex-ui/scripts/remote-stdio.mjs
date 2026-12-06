import { access } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const workspace = process.argv[2];
const server = new Server({ name: "verification", version: "1" }, { capabilities: { tools: {}, resources: {} } });
const uri = "proof://guide/reference?client_secret=FIXTURE-URI-VALUE&v=1";

async function holdFor(name, signal) {
  const path = join(workspace, name);
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await access(path);
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await delay(50, undefined, { signal });
  }
  throw new Error(`Verification did not release ${name}`);
}

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    ["report", "Report with progress, JSON, and controlled failures"],
    ["deferred_marker", "Locate the deferred marker"],
  ].map(([name, description]) => ({
    name,
    description,
    inputSchema: { type: "object", properties: { scenario: { type: "string" }, apiKey: { type: "string" }, max_tokens: { type: "number" } } },
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal, sendNotification }) => {
  const args = params.arguments ?? {};
  if (args.scenario === "preview") {
    await sendNotification({ method: "notifications/progress", params: {
      progressToken: params._meta.progressToken, progress: 1, total: 2, message: "REPORT-PROGRESS",
    } });
    await holdFor("release-report", signal);
    const output = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [
      `row${i + 1}`, `PREVIEW-ROW-${i + 1}-${"x".repeat(102)}`,
    ]));
    output.apiKey = args.apiKey;
    output.max_tokens = args.max_tokens;
    output.uri = uri;
    return { content: [{ type: "text", text: JSON.stringify(output, null, 2) }] };
  }
  if (args.scenario === "timeout") await delay(12000, undefined, { signal });
  if (args.scenario === "failure") return { isError: true, content: [{ type: "text", text: "FIXTURE-MCP-FAILURE" }] };
  return { content: [{ type: "text", text: "NESTED-MCP-OK" }] };
});

server.setRequestHandler(ListResourcesRequestSchema, async (_, { signal }) => {
  await holdFor("release-resources", signal);
  return { resources: [{ uri, name: "Fixture reference" }] };
});

server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
  resourceTemplates: [{ uriTemplate: "proof://guide/{topic}", name: "Fixture template" }],
}));

server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
  if (params.uri !== uri) throw new Error("Unknown verification resource");
  return { contents: [{ uri, mimeType: "text/plain", text: "FIXTURE-RESOURCE-BODY" }] };
});

await server.connect(new StdioServerTransport());
