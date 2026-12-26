import fs, { appendFileSync, existsSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Socket, Server } from "node:net";
import { relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";

const root = process.env.AUDIT_ROOT;
const fixture = JSON.parse(readFileSync(`${root}/transport.json`, "utf8"));
const credentials = JSON.parse(readFileSync(`${root}/agent/auth.json`, "utf8"))["openai-codex"];
const origin = "https://chatgpt.com";
let catalogNumber = 0;
let responseNumber = 0;

function record(type, details = {}) {
  appendFileSync(`${root}/events.jsonl`, `${JSON.stringify({ type, elapsedMs: performance.now(), ...details })}\n`);
}

// Record destinations even if a file is removed before the final scan. Never log its contents.
function observeWrites() {
  const seen = new Set();
  const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
  function destination(target) {
    if (typeof target !== "string" && !Buffer.isBuffer(target) && !(target instanceof URL)) return;
    const path = relative(root, target instanceof URL ? fileURLToPath(target) : String(target));
    if (path === "events.jsonl" || path.startsWith("../") || seen.has(path)) return;
    seen.add(path);
    record("file_write", { path });
  }
  for (const api of [fs, fs.promises]) {
    for (const key of Object.keys(api)) {
      const op = key.replace(/Sync$/, "");
      if (!["open", "writeFile", "appendFile", "createWriteStream", "rename", "copyFile", "cp"].includes(op)) continue;
      const index = ["rename", "copyFile", "cp"].includes(op) ? 1 : 0;
      const original = api[key];
      api[key] = function (...args) {
        const flags = args[1];
        const writes = op !== "open" || (typeof flags === "number"
          ? flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)
          : typeof flags === "string" && /[wa+]/.test(flags));
        if (writes) destination(args[index]);
        return original.apply(this, args);
      };
    }
  }
  syncBuiltinESMExports();
}

// Observe Pi's first bracketed-paste enable and badge on the same timeline as fetch.
if (process.env.VERIFY_CATALOG_STARTUP === "1") {
  observeWrites();
  const write = process.stdout.write;
  const markers = new Map([["terminal_start", Buffer.from("\x1b[?2004h")], ["first_bolt", Buffer.from("\u{f140b}")]]);
  let tail = Buffer.alloc(0);
  process.stdout.write = function (chunk, ...args) {
    if (markers.size) {
      const bytes = Buffer.concat([tail, Buffer.from(chunk)]);
      for (const [name, marker] of markers) {
        if (bytes.includes(marker)) {
          record(name);
          markers.delete(name);
        }
      }
      tail = bytes.subarray(-8);
    }
    return write.call(this, chunk, ...args);
  };
}

function unexpected(details) {
  record("blocked", details);
  throw new Error("Unexpected network operation in the offline fixture");
}

// Block socket fallback as well as fetch. There is no local server or listening port.
Socket.prototype.connect = () => unexpected({ operation: "connect" });
Server.prototype.listen = () => unexpected({ operation: "listen" });

function catalog() {
  const sol = fixture.plan === "pro-100" ? ["fast"] : ["fast", "ultrafast"];
  const marker = process.env.VERIFY_CATALOG_MARKER;
  return Response.json({
    models: [
      { slug: "gpt-6.2-sol", service_tiers: sol.map(id => ({ id })) },
      { slug: "gpt-6.2-astra", service_tiers: [{ id: "fast" }] },
      { slug: "gpt-plain", service_tiers: [] },
      ...(marker ? [{ slug: marker, service_tiers: sol.map(id => ({ id })) }] : []),
    ],
  });
}

function completion(serviceTier) {
  const id = `resp_fixture_${++responseNumber}`;
  const item = { id: `msg_fixture_${responseNumber}`, type: "message", role: "assistant", phase: "final_answer" };
  const reply = "Mock response complete.";
  const events = [
    { type: "response.created", response: { id, status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_text.delta", output_index: 0, delta: reply },
    { type: "response.output_item.done", output_index: 0, item: {
      ...item, content: [{ type: "output_text", text: reply }],
    } },
    { type: "response.completed", response: {
      id, status: "completed", service_tier: serviceTier, end_turn: true,
      usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
    } },
  ];
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

async function respond(request) {
  const encoding = request.headers.get("content-encoding");
  const bytes = Buffer.from(await request.arrayBuffer());
  const body = JSON.parse((encoding === "zstd" ? zstdDecompressSync(bytes) : bytes).toString("utf8"));
  const tier = body.service_tier ?? null;
  const rejection = fixture.rejectUltrafast && tier === "ultrafast";
  // Count only the fixture body marker. Never archive request text or credentials.
  const marker = process.env.VERIFY_SKILL_MARKER;
  record("response", {
    model: body.model, tier, hasTier: Object.hasOwn(body, "service_tier"), encoding, status: rejection ? 400 : 200,
    ...(marker ? { skillBodies: JSON.stringify(body).split(marker).length - 1 } : {}),
  });
  if (rejection) {
    return Response.json({ error: {
      message: "Fixture service tier rejected before generation.", type: "invalid_request_error",
      param: "service_tier", code: "unsupported_value",
    } }, { status: 400 });
  }
  return completion(tier ?? "default");
}

async function fixtureFetch(input, init) {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const { method, headers, redirect } = request;
  record("fetch", { method, origin: url.origin, pathname: url.pathname });
  if (fixture.plan === "offline" || process.env.PI_OFFLINE === "1") {
    return unexpected({ operation: "fetch" });
  }
  if (url.origin === "https://pi.dev" && method === "GET" && url.pathname.startsWith("/api/models/providers/")) {
    return Response.json([]);
  }
  if (url.origin === "https://gateway.invalid" && method === "POST" && url.pathname === "/v1/responses" &&
      process.env.VERIFY_GATEWAY_KEY && headers.get("authorization") === `Bearer ${process.env.VERIFY_GATEWAY_KEY}`) {
    return respond(request);
  }
  if (url.origin !== origin) return unexpected({ operation: "fetch" });
  if (!credentials || headers.get("authorization") !== `Bearer ${credentials.access}` ||
      headers.get("chatgpt-account-id") !== credentials.accountId) {
    return unexpected({ operation: "fixture auth mismatch" });
  }
  if (method === "GET" && url.pathname === "/backend-api/codex/models" &&
      url.search === "?client_version=0.177.3" && (redirect === "manual" || redirect === "error")) {
    // Leave time for a cold-start footer paint before a restart catalog resolves.
    const attempt = ++catalogNumber;
    const { delayMs = 300, status = 200, hold } = fixture.catalog?.[attempt - 1] ?? {};
    try {
      while (hold && !existsSync(`${root}/release-catalog`)) {
        await delay(10, undefined, { signal: request.signal });
      }
      await delay(delayMs, undefined, { signal: request.signal });
    } catch (error) {
      if (request.signal.aborted) record("catalog_aborted", { attempt });
      throw error;
    }
    record("catalog_response", { attempt, status });
    return status === 200 ? catalog() : Response.json({ error: "Fixture catalog unavailable." }, { status });
  }
  if (method === "POST" && url.pathname === "/backend-api/codex/responses") {
    return respond(request);
  }
  return unexpected({ operation: "fixture route mismatch" });
}

// Pi installs Undici globals during CLI setup. Keep this child-only interceptor in place.
Object.defineProperty(globalThis, "fetch", { get: () => fixtureFetch, set: () => {}, configurable: true });

record("transport_ready", { plan: fixture.plan });
