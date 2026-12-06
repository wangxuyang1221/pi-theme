import assert from "node:assert/strict";
import { test } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ResultCache } from "../../shared/ui/codemode-data.js";
import {
  classifyRemoteFailureStatus,
  isRemoteTool,
  parseRemoteIdentity,
  prepareRemotePreview,
} from "../../shared/ui/mcp-tool-preview.js";
import {
  isSecretKey,
  redactDisplayText,
  redactValueBounded,
  sanitizeDisplayText,
  sanitizeInlineText,
  SECRET_KEY_RE,
} from "../../shared/ui/sanitize.js";
import {
  paintOverlayBackground,
  previewVisualLines,
} from "../../shared/ui/tool-preview-lines.js";
import { withEnv } from "../env.js";

test("isRemoteTool and parseRemoteIdentity match MCP, resources, and tool_search only", () => {
  assert.equal(isRemoteTool("mcp__github__search_issues"), true);
  assert.equal(isRemoteTool("list_mcp_resources"), true);
  assert.equal(isRemoteTool("list_mcp_resource_templates"), true);
  assert.equal(isRemoteTool("read_mcp_resource"), true);
  assert.equal(isRemoteTool("tool_search"), true);
  assert.equal(isRemoteTool("read"), false);
  assert.equal(isRemoteTool("custom_chart_tool"), false);

  const fallback = parseRemoteIdentity("mcp__my_srv__run_query");
  assert.deepEqual(fallback, {
    kind: "mcp-call",
    rawName: "mcp__my_srv__run_query",
    server: "my_srv",
    tool: "run_query",
    label: "my_srv/run_query",
    authoritative: false,
  });

  const upgraded = parseRemoteIdentity("mcp__my_srv__run_query_1a2b3c4d", {
    server: "my-srv",
    tool: "run-query",
  });
  assert.equal(upgraded?.label, "my-srv/run-query");
  assert.equal(upgraded?.authoritative, true);
});

test("SECRET_KEY_RE and redaction protect credentials without over-redacting token counts", () => {
  assert.equal(SECRET_KEY_RE.test("api_key"), true);
  assert.equal(SECRET_KEY_RE.test("apiKey"), true);
  assert.equal(SECRET_KEY_RE.test("access_token"), true);
  assert.equal(SECRET_KEY_RE.test("authorization"), true);
  assert.equal(SECRET_KEY_RE.test("token"), true);
  assert.equal(SECRET_KEY_RE.test("password"), true);
  assert.equal(SECRET_KEY_RE.test("cookie"), true);

  // Must NOT over-redact common non-secret control or author fields (S10).
  assert.equal(SECRET_KEY_RE.test("max_tokens"), false);
  assert.equal(SECRET_KEY_RE.test("tokenCount"), false);
  assert.equal(SECRET_KEY_RE.test("page_token"), false);
  assert.equal(SECRET_KEY_RE.test("tokenizer"), false);
  assert.equal(SECRET_KEY_RE.test("author"), false);
  assert.equal(SECRET_KEY_RE.test("author_id"), false);
  assert.equal(isSecretKey("author"), false);
  assert.equal(isSecretKey("author_id"), false);
  assert.equal(isSecretKey("authorId"), false);
  assert.equal(isSecretKey("auth"), true);
  assert.equal(isSecretKey("basic_auth"), true);
  assert.equal(isSecretKey("authHeader"), true);

  const syntheticEndpoint = ["https://", "demo-user", ":", "demo-pass", "@example.com/v1?api_key=abc123&page=2"].join("");
  const original: Record<string, unknown> = {
    query: "vitest",
    api_key: "synthetic-key-fixture",
    max_tokens: 4096,
    endpoint: syntheticEndpoint,
  };
  Object.defineProperty(original, "getterSecret", {
    enumerable: true,
    get() {
      throw new Error("getter must not be invoked");
    },
  });
  const snap = redactValueBounded(original);
  const redacted = snap.value as Record<string, unknown>;
  assert.equal(redacted.api_key, "[redacted]");
  assert.equal(redacted.max_tokens, 4096);
  assert.equal(redacted.endpoint, "https://example.com/v1?api_key=[redacted]&page=2");
  // Input object must remain untouched.
  assert.equal(original.api_key, "synthetic-key-fixture");

  const line = redactDisplayText("Authorization: Bearer supersecret123456 data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==");
  assert.ok(!line.includes("supersecret123456"));
  assert.ok(line.includes("data:image/png;base64,[omitted]"));

  // S3 & S10: JSON MCP results redact `token`/`api_key`/`auth` while keeping `max_tokens`/`author`/`author_id`.
  const jsonRes = prepareRemotePreview({
    toolName: "mcp__demo__auth_info",
    args: {},
    result: {
      content: [{
        type: "text",
        text: JSON.stringify({
          token: "sample-value",
          api_key: "demo-abc",
          max_tokens: 512,
          author: "Ada",
          author_id: 42,
        }),
      }],
      details: { server: "demo", tool: "auth_info" },
    },
    isPartial: false,
    isError: false,
    executionStarted: true,
  });
  assert.ok(jsonRes.prettyJsonLines && jsonRes.prettyJsonLines.length > 1);
  const parsedCollapsed = JSON.parse(jsonRes.bodyText);
  const parsedExpanded = JSON.parse(jsonRes.prettyJsonLines.join("\n"));
  assert.deepEqual(parsedCollapsed, {
    token: "[redacted]",
    api_key: "[redacted]",
    max_tokens: 512,
    author: "Ada",
    author_id: 42,
  });
  assert.deepEqual(parsedExpanded, parsedCollapsed);

  // S4 & S15: Custom URI schemes, IPv6 literals, percent-encoded template params, and idempotent double redaction.
  assert.equal(
    redactDisplayText("docs://reference/item?token=DEMO-VALUE&v=1"),
    "docs://reference/item?token=[redacted]&v=1",
  );
  const onceRedacted = redactDisplayText("docs://reference/item?client_secret=DEMO-URI&v=1");
  assert.equal(onceRedacted, "docs://reference/item?client_secret=[redacted]&v=1");
  assert.equal(redactDisplayText(onceRedacted), onceRedacted);
  assert.equal(
    redactDisplayText("http://[::1]/?signature=DEMO"),
    "http://[::1]/?signature=[redacted]",
  );
  assert.equal(
    redactDisplayText("https://example.com/Report_(final).pdf?signature=DEMO"),
    "https://example.com/Report_(final).pdf?signature=[redacted]",
  );
  assert.equal(
    redactDisplayText("(https://example.com/Report_(Q4_(final)).pdf?signature=DEMO)"),
    "(https://example.com/Report_(Q4_(final)).pdf?signature=[redacted])",
  );
  assert.equal(
    redactDisplayText("https://example.com/O'Reilly.pdf?signature=DEMO"),
    "https://example.com/O'Reilly.pdf?signature=[redacted]",
  );
  assert.equal(
    redactDisplayText("'https://example.com/O'Reilly.pdf?signature=DEMO'"),
    "'https://example.com/O'Reilly.pdf?signature=[redacted]'",
  );
  assert.equal(
    redactDisplayText("https://a.example/x?page=1\u00a0https://b.example/y?signature=DEMO"),
    "https://a.example/x?page=1\u00a0https://b.example/y?signature=[redacted]",
  );
  const nelUrls = "https://a.example/x?page=1\u0085https://b.example/y?signature=DEMO";
  assert.equal(
    redactDisplayText(nelUrls),
    "https://a.example/x?page=1\u0085https://b.example/y?signature=[redacted]",
  );
  assert.ok(!sanitizeDisplayText(nelUrls).includes("DEMO"));
  assert.ok(!sanitizeInlineText(nelUrls).includes("DEMO"));
  assert.ok(!String((redactValueBounded({ text: nelUrls }).value as Record<string, unknown>).text).includes("DEMO"));
  const nelPreview = prepareRemotePreview({
    toolName: "mcp__demo__links",
    args: { note: nelUrls },
    result: { content: [{ type: "text", text: nelUrls }], details: { server: "demo", tool: "links" } },
    isPartial: false,
    isError: false,
    executionStarted: true,
  });
  assert.ok(!nelPreview.bodyText.includes("DEMO"));
  assert.ok(!(nelPreview.argumentSummary ?? "").includes("DEMO"));
  assert.equal(
    redactDisplayText("docs://{server}/item?client_%73ecret=DEMO-VALUE&v=1"),
    "docs://{server}/item?client_secret=[redacted]&v=1",
  );
  // Invalid port forces the `catch` fallback in redactUrl and still decodes percent-encoded secret param names.
  assert.equal(
    redactDisplayText("http://host:badport/item?client_%73ecret=DEMO-VALUE&v=1"),
    "http://host:badport/item?client_%73ecret=[redacted]&v=1",
  );

  // S13: Non-secret prefixes (e.g. `Error:`) must not shield subsequent secret key=value pairs.
  assert.equal(
    redactDisplayText("Error: token=DEMO-TEXT"),
    "Error: token=[redacted]",
  );

  // S8: Oversized (>24 KiB) truncated JSON redacts scalar, composite, newline-before-colon, and numeric secret values.
  const hugeJson = `{\n  "token":\n    123456,\n  "credentials"\n    : ["DEMO-LIST"],\n  "author": "Ada",\n  "big": "${"A".repeat(26_000)}"\n}`;
  const hugeRes = prepareRemotePreview({
    toolName: "mcp__demo__big",
    args: {},
    result: { content: [{ type: "text", text: hugeJson }], details: { server: "demo", tool: "big" } },
    isPartial: false,
    isError: false,
    executionStarted: true,
  });
  assert.equal(hugeRes.availability, "limited");
  assert.ok(!hugeRes.bodyText.includes("123456"));
  assert.ok(!hugeRes.bodyText.includes("DEMO-LIST"));
  assert.ok(hugeRes.bodyText.includes("Ada"));

  // S11: 10-level nested JSON preserves leaf intact; 16-level JSON marks limited + explicit [truncated].
  const makeNested = (depth: number): Record<string, unknown> => {
    let cur: Record<string, unknown> = { leaf: "LEAF-VALUE" };
    for (let i = 0; i < depth; i++) cur = { child: cur };
    return cur;
  };
  const deep10 = prepareRemotePreview({
    toolName: "mcp__demo__deep",
    args: {},
    result: { content: [{ type: "text", text: JSON.stringify(makeNested(10)) }] },
    isPartial: false,
    isError: false,
    executionStarted: true,
  });
  assert.equal(deep10.availability, "complete");
  assert.ok(deep10.prettyJsonLines?.join("\n").includes("LEAF-VALUE"));

  const deep16 = prepareRemotePreview({
    toolName: "mcp__demo__deep",
    args: {},
    result: { content: [{ type: "text", text: JSON.stringify(makeNested(16)) }] },
    isPartial: false,
    isError: false,
    executionStarted: true,
  });
  assert.equal(deep16.availability, "limited");
  assert.ok(deep16.prettyJsonLines?.join("\n").includes("[truncated]"));
});

test("prepareRemotePreview strips only verified MCP truncation envelope and parses structured discovery", () => {
  const realPath = "/tmp/pi-mcp-abc123.txt";
  const truncated = prepareRemotePreview({
    toolName: "mcp__demo__fetch",
    args: { id: 1 },
    result: {
      content: [{
        type: "text",
        text: `Warning: truncated output (original token count: 9000)\nTotal output lines: 400\n\nHEAD…1000 chars truncated…TAIL\n\n[Full output: ${realPath} (read it with offset/limit)]`,
      }],
      details: { server: "demo", tool: "fetch", fullOutputPath: realPath },
    },
    isPartial: false,
    isError: false,
    executionStarted: true,
  });
  assert.equal(truncated.fullOutputPath, realPath);
  assert.equal(truncated.bodyText, "HEAD…1000 chars truncated…TAIL");

  // Unverified [Full output: ...] inside normal prose must NOT be stripped.
  const spoofed = prepareRemotePreview({
    toolName: "mcp__demo__fetch",
    args: {},
    result: {
      content: [{ type: "text", text: "Hello\n\n[Full output: /etc/passwd (read it with offset/limit)]" }],
      details: { server: "demo", tool: "fetch" },
    },
    isPartial: false,
    isError: false,
    executionStarted: true,
  });
  assert.equal(spoofed.fullOutputPath, undefined);
  assert.match(spoofed.bodyText, /\/etc\/passwd/);

  // Structured list_mcp_resources with nextCursor and partial server errors.
  const resources = prepareRemotePreview({
    toolName: "list_mcp_resources",
    args: { server: "docs" },
    result: {
      content: [{
        type: "text",
        text: JSON.stringify({
          server: "docs",
          resources: [
            { server: "docs", uri: "docs://api", name: "API", mimeType: "text/markdown" },
            { server: "docs", uri: "docs://cli", name: "CLI" },
          ],
          nextCursor: "next-2",
          errors: [{ server: "offline", error: "ECONNREFUSED" }],
        }),
      }],
    },
    isPartial: false,
    isError: false,
    executionStarted: true,
  });
  assert.equal(resources.summary, "2 resources · More available");
  assert.equal(resources.items.length, 2);
  assert.deepEqual(resources.notices, ["1 server could not be listed"]);

  // Structured tool_search (0 and N matches).
  const emptySearch = prepareRemotePreview({
    toolName: "tool_search",
    args: { query: "missing" },
    result: { content: [{ type: "text", text: "No matching tools found." }], details: { loaded: [] } },
    isPartial: false,
    isError: false,
    executionStarted: true,
  });
  assert.equal(emptySearch.summary, "No matching tools found");

  const hitSearch = prepareRemotePreview({
    toolName: "tool_search",
    args: { query: "status" },
    result: {
      content: [{ type: "text", text: "Loaded 1 tool:\n- mcp__demo__status: Get status" }],
      details: { loaded: ["mcp__demo__status"] },
    },
    isPartial: false,
    isError: false,
    executionStarted: true,
  });
  assert.equal(hitSearch.summary, "Loaded 1 tool · demo/status");
});

test("classifyRemoteFailureStatus strictly distinguishes host timeouts/aborts from MCP protocol errors", () => {
  assert.equal(
    classifyRemoteFailureStatus([{ type: "text", text: "MCP request timed out after 500ms" }], undefined, true),
    "timed_out",
  );
  assert.equal(
    classifyRemoteFailureStatus([{ type: "text", text: "MCP request aborted" }], undefined, true),
    "interrupted",
  );
  assert.equal(
    classifyRemoteFailureStatus([{ type: "text", text: "Operation aborted" }], {}, true),
    "interrupted",
  );
  // Protocol error carrying server/tool details stays "failed" even if text mimics timeout.
  assert.equal(
    classifyRemoteFailureStatus(
      [{ type: "text", text: "MCP request timed out after 500ms" }],
      { server: "demo", tool: "fetch" },
      true,
    ),
    "failed",
  );
  assert.equal(
    classifyRemoteFailureStatus([{ type: "text", text: "MCP request timed out after 500ms" }], undefined, false),
    "completed",
  );
});

test("previewVisualLines bounds giant single-line payloads and handles CJK safely", () => {
  const huge = JSON.stringify({ data: "中文测试".repeat(3000) });
  const prev = previewVisualLines(huge, 40, 5);
  assert.equal(prev.lines.length, 5);
  assert.equal(prev.scanLimited, true);
  assert.ok(prev.lines.every((line) => visibleWidth(line) <= 40));
});

test("ResultCache strips base64 images before budgeting trailing text blocks", () => {
  const cache = new ResultCache();
  cache.set("call-1", {
    content: [
      { type: "image", mimeType: "image/png", data: "A".repeat(200_000) },
      { type: "text", text: "TRAILING-IMPORTANT-TEXT" },
    ],
  });
  const captured = cache.get("call-1");
  assert.ok(captured);
  assert.equal(captured.complete, false);
  const combined = captured.result.content.map((b) => b.text).join("\n");
  assert.match(combined, /\[Image: image\/png; binary preview unavailable\]/);
  assert.match(combined, /TRAILING-IMPORTANT-TEXT/);
});

test("paintOverlayBackground restores surface bg after both ESC[0m and nested diff ESC[49m", () => {
  const surfaceBg = "\x1b[48;2;42;42;46m";
  const diffAddBg = "\x1b[48;2;33;58;43m";
  const lineWithDiff = `│ ${diffAddBg}+const x = 1;\x1b[0m\x1b[49m   │`;
  const painted = paintOverlayBackground(lineWithDiff, 30, surfaceBg);
  assert.ok(painted.startsWith(surfaceBg));
  assert.ok(painted.includes(diffAddBg));
  assert.ok(painted.includes(`\x1b[49m${surfaceBg}`));
  assert.ok(painted.endsWith("\x1b[49m"));

  withEnv({ NO_COLOR: "1" }, () => {
    const plain = paintOverlayBackground("│ plain │", 20, surfaceBg);
    assert.ok(!plain.includes("\x1b["));
    assert.equal(visibleWidth(plain), 20);
  });
});
