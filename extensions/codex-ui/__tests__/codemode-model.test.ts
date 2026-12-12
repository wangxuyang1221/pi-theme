import assert from "node:assert/strict";
import { test } from "vitest";
import { CodemodeStore } from "../../../shared/ui/codemode-model.js";
import { ResultCache } from "../../../shared/ui/codemode-data.js";

const start = (id: string, name = "codemode", parentToolCallId?: string) => ({ type: "tool_execution_start", toolCallId: id, toolName: name, parentToolCallId, args: name === "codemode" ? { code: "text(1)" } : { path: "a.ts" } });
const end = (id: string, name: string, error: boolean, parentToolCallId?: string) => ({ type: "tool_execution_end", toolCallId: id, toolName: name, parentToolCallId, isError: error, result: { content: [{ type: "text", text: error ? "denied" : "ok" }] } });

test("codemode keeps stable nested order and failed children when the script succeeds", () => {
  const store = new CodemodeStore();
  store.event(start("p"));
  store.event(start("p/1", "read", "p"));
  store.event(start("p/2", "bash", "p"));
  store.event(end("p/2", "bash", true, "p"));
  store.event(end("p/1", "read", false, "p"));
  store.event(end("p", "codemode", false));
  const row = store.get("p");
  assert.ok(row);
  assert.equal(row.status, "completed");
  assert.deepEqual(row.calls.map(call => call.id), ["p/1", "p/2"]);
  assert.equal(row.counts.error, 1);
  assert.equal(row.calls[1].status, "error");
});

test("live snapshots only scan appended tool entries, while tracking model call transitions", () => {
  const store = new CodemodeStore(); store.event(start("p"));
  let reads = 0;
  const calls: unknown[] = [];
  for (let i = 0; i < 100; i++) {
    calls.push({ id: "p/?", get name() { reads++; return "read"; }, args: "{}", status: "running" });
    store.event({ type: "tool_execution_update", toolName: "codemode", toolCallId: "p", partialResult: { details: { calls } } });
  }
  assert.ok(reads <= 200, `Read unchanged tool names ${reads} times`);
  assert.equal(store.get("p")!.calls.length, 0);
  calls.push({ id: "p/models.classify/1", name: "models.classify", args: "provider/model", status: "running" });
  store.event({ type: "tool_execution_update", toolName: "codemode", toolCallId: "p", partialResult: { details: { calls } } });
  calls[100] = { id: "p/models.classify/1", name: "models.classify", args: "provider/model", status: "error", error: "classifier unavailable" };
  store.event({ type: "tool_execution_update", toolName: "codemode", toolCallId: "p", partialResult: { details: { calls } } });
  assert.equal(store.get("p")!.counts.error, 1);
  assert.equal(store.get("p")!.calls[0].model, true);
});

test("restoration preserves nested ancestry, missing arguments and incomplete metadata", () => {
  const store = new CodemodeStore();
  store.rebuild([{ role: "assistant", content: [{ type: "toolCall", id: "p", name: "codemode", arguments: { code: "text(1)" } }] },
    { role: "toolResult", toolCallId: "p", toolName: "codemode", isError: false, content: [], nestedCalls: { complete: false, calls: [
      { id: "p/1", name: "outer", status: "ok", arguments: {} }, { id: "p/1/1", name: "read", status: "error", argumentsBytes: 9000, error: "denied" },
    ] } }]);
  const row = store.get("p")!;
  assert.equal(row.calls[1].parentId, "p/1"); assert.equal(row.calls[1].depth, 1);
  assert.equal(row.incomplete, true); assert.equal(row.calls[1].argsComplete, false);
  assert.equal(row.calls[1].startedAt, undefined); assert.equal(store.results.size, 0);
  store.event(end("p/1/1", "read", false, "p/1"));
  assert.equal(row.calls[1].status, "error");
  store.rebuild([]); assert.equal(store.latest(), undefined); assert.equal(row.evicted, true);
});

test("result and row budgets evict only UI evidence without altering execution results", () => {
  const cache = new ResultCache(4096, 1024);
  const store = new CodemodeStore({ rows: 2, calls: 2 }, cache);
  const input = { content: [{ type: "text", text: "x".repeat(1024 * 1024) }], details: { diff: "large" } };
  for (let i = 0; i < 30; i++) cache.set(String(i), input);
  assert.ok(cache.bytes <= 4096); assert.ok(cache.size < 30); assert.equal(input.content[0].text.length, 1024 * 1024);
  assert.equal(cache.get("29")!.complete, false);
  for (let i = 0; i < 5; i++) { store.event(start(String(i))); for (let j = 0; j < 3; j++) store.event(start(`${i}/${j}`, "read", String(i))); }
  assert.equal(store.size, 2); assert.equal(store.get("4")!.calls.length, 2); assert.equal(store.get("4")!.incomplete, true);
});

test("persisted unfinished metadata does not downgrade an observed cancellation", () => {
  const store = new CodemodeStore(); store.event(start("p")); store.event(start("p/1", "bash", "p"));
  store.event({ ...end("p", "codemode", true), result: { content: [{ type: "text", text: "Script error:\nScript aborted: signal" }], details: { calls: [{ id: "p/1", name: "bash", args: "{}", status: "cancelled" }] } } });
  store.message({ role: "toolResult", toolName: "codemode", toolCallId: "p", isError: true, content: [{ type: "text", text: "Script error:\nScript aborted: signal" }], nestedCalls: { complete: false, calls: [{ id: "p/1", name: "bash", arguments: {}, status: "unfinished" }] } });
  assert.equal(store.get("p")!.calls[0].status, "cancelled");
  assert.equal(store.get("p")!.counts.cancelled, 1);
});

test("placeholder /? cancelled entries reconcile onto running and restored unfinished child calls without duplicating rows", () => {
  const liveStore = new CodemodeStore();
  liveStore.event({
    type: "tool_execution_start",
    toolName: "codemode",
    toolCallId: "remote-proof-10",
    args: { code: 'await tools.bash({command:"sleep 6"});' },
  });
  liveStore.event({
    type: "tool_execution_start",
    toolName: "bash",
    toolCallId: "remote-proof-10/1",
    parentToolCallId: "remote-proof-10",
    args: { command: "sleep 6" },
  });
  // Parent timeout ends BEFORE child end and carries a `/?` placeholder with status `cancelled`.
  liveStore.event({
    type: "tool_execution_end",
    toolName: "codemode",
    toolCallId: "remote-proof-10",
    isError: true,
    durationMs: 704,
    result: {
      content: [
        { type: "text", text: "Script failed\nWall time 0.7 seconds\nOutput:\n" },
        { type: "text", text: "Script error:\nScript timed out: Execution timed out after 700 ms" },
      ],
      details: {
        calls: [{ id: "remote-proof-10/?", name: "bash", args: '{"command":"sleep 6"}', status: "cancelled" }],
      },
    },
  });
  // Late child abort arrives after parent already settled.
  liveStore.event({
    type: "tool_execution_end",
    toolName: "bash",
    toolCallId: "remote-proof-10/1",
    parentToolCallId: "remote-proof-10",
    isError: true,
    result: { content: [{ type: "text", text: "Command aborted" }], details: {} },
  });
  const liveRow = liveStore.get("remote-proof-10")!;
  assert.equal(liveRow.status, "timed_out");
  assert.equal(liveRow.calls.length, 1);
  assert.equal(liveRow.calls[0]!.id, "remote-proof-10/1");
  assert.equal(liveRow.calls[0]!.status, "cancelled");
  assert.equal(liveRow.counts.cancelled, 1);
  assert.equal(liveRow.counts.unknown, 0);

  // Replaying the persisted toolResult at priority 3 must keep the reconciled child deduplicated.
  const persistedResult = {
    role: "toolResult",
    toolCallId: "remote-proof-10",
    toolName: "codemode",
    isError: true,
    content: [{ type: "text", text: "Script error:\nScript timed out: Execution timed out after 700 ms" }],
    nestedCalls: {
      complete: true,
      calls: [{ id: "remote-proof-10/1", name: "bash", status: "unfinished", arguments: { command: "sleep 6" } }],
    },
    details: {
      calls: [{ id: "remote-proof-10/?", name: "bash", args: '{"command":"sleep 6"}', status: "cancelled" }],
    },
  };
  liveStore.message(persistedResult);
  assert.equal(liveRow.calls.length, 1);
  assert.equal(liveRow.calls[0]!.id, "remote-proof-10/1");
  assert.equal(liveRow.counts.cancelled, 1);

  // Restored session holds both `nestedCalls` (`unfinished`) and `details` (`/?` + `cancelled`).
  const restoredStore = new CodemodeStore();
  restoredStore.rebuild([
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "remote-proof-10", name: "codemode", arguments: { code: 'await tools.bash({command:"sleep 6"});' } }],
    },
    persistedResult,
  ]);
  const restoredRow = restoredStore.get("remote-proof-10")!;
  assert.equal(restoredRow.status, "timed_out");
  assert.equal(restoredRow.calls.length, 1);
  assert.equal(restoredRow.calls[0]!.id, "remote-proof-10/1");
  assert.equal(restoredRow.calls[0]!.status, "cancelled");
  assert.equal(restoredRow.counts.cancelled, 1);
  assert.equal(restoredRow.counts.unknown, 0);
});

test("printed diagnostics cannot override the final script error", () => {
  const store = new CodemodeStore(); store.event(start("p"));
  store.event({ ...end("p", "codemode", true), result: { content: [{ type: "text", text: "Script failed\nWall time 1 seconds\nOutput:\nScript error:\nScript timed out: fake output\nScript error:\nError: actual failure" }] } });
  assert.equal(store.get("p")!.status, "failed");
});

test("only host codemode diagnostic framing classifies timeout and interruption", () => {
  const store = new CodemodeStore();
  for (const [id, text, status] of [["a", "Script error:\nScript timed out: deadline", "timed_out"], ["b", "Script error:\nScript aborted: signal", "interrupted"], ["c", "Script timed out: user text", "failed"]]) {
    store.event(start(id));
    store.event({ ...end(id, "codemode", true), result: { content: [{ type: "text", text }] } });
    assert.equal(store.get(id)!.status, status);
  }
});

test("models.generateImages tracks public model-ref metadata and rebuilds scripts with third options arg", () => {
  const store = new CodemodeStore();
  store.event({
    type: "tool_execution_start",
    toolName: "codemode",
    toolCallId: "img-live",
    args: { code: 'await models.generateImages({ provider: "radius", id: "image-1" }, { input: [{ type: "text", text: "logo" }] }, { aspectRatio: "16:9", size: "2K" })' },
  });
  store.event({
    type: "tool_execution_update",
    toolName: "codemode",
    toolCallId: "img-live",
    partialResult: { details: { calls: [{ id: "img-live/models.generateImages/1", name: "models.generateImages", args: "radius/image-1", status: "running" }] } },
  });
  assert.equal(store.get("img-live")!.calls[0]!.model, true);
  assert.equal(store.get("img-live")!.calls[0]!.args.preview, "radius/image-1");

  store.event({
    type: "tool_execution_end",
    toolName: "codemode",
    toolCallId: "img-live",
    isError: false,
    result: {
      content: [{ type: "text", text: "Script completed\nWall time 0.4s\nOutput:\ngenerated 1 image" }],
      details: {
        calls: [
          { id: "img-live/models.generateImages/1", name: "models.generateImages", args: "radius/image-1", status: "ok", durationMs: 320 },
          { id: "img-live/models.generateImages/2", name: "models.generateImages", args: "openrouter/img-fail", status: "error", error: "provider error" },
        ],
      },
    },
  });
  const live = store.get("img-live")!;
  assert.equal(live.counts.ok, 1);
  assert.equal(live.counts.error, 1);
  assert.equal(live.calls[1]!.error, "provider error");

  store.rebuild([
    {
      role: "assistant",
      content: [{
        type: "toolCall",
        id: "img-hist",
        name: "codemode",
        arguments: { code: 'await models.generateImages({ provider: "radius", id: "image-1" }, { input: [{ type: "text", text: "logo" }] }, { aspectRatio: "1:1", size: "1K" })' },
      }],
    },
    {
      role: "toolResult",
      toolCallId: "img-hist",
      toolName: "codemode",
      isError: false,
      content: [{ type: "text", text: "ok" }],
      details: { calls: [{ id: "img-hist/models.generateImages/1", name: "models.generateImages", args: "radius/image-1", status: "ok" }] },
    },
  ]);
  const rebuilt = store.get("img-hist")!;
  assert.equal(rebuilt.calls.length, 1);
  assert.equal(rebuilt.calls[0]!.model, true);
  assert.match(rebuilt.code, /aspectRatio/);
});

test("pending-namespace /? wait shows live, promotes in-place on case-normalized start, and keeps authoritative total duration", () => {
  const store = new CodemodeStore();
  store.event(start("pn-ok"));
  store.event({
    type: "tool_execution_update",
    toolName: "codemode",
    toolCallId: "pn-ok",
    partialResult: {
      details: {
        calls: [{ id: "pn-ok/?", name: "late__Echo", args: '{"msg":"hi"}', status: "running" }],
      },
    },
  });
  const live = store.get("pn-ok")!;
  assert.equal(live.calls.length, 1);
  assert.equal(live.counts.running, 1);
  assert.equal(live.calls[0]!.name, "late__Echo");

  store.event({
    type: "tool_execution_start",
    toolName: "late__echo",
    toolCallId: "pn-ok/1",
    parentToolCallId: "pn-ok",
    args: { msg: "hi" },
  });
  assert.equal(live.calls.length, 1);
  assert.equal(live.calls[0]!.id, "pn-ok/1");
  assert.equal(live.calls[0]!.name, "late__echo");
  assert.equal(live.counts.running, 1);

  store.event({
    type: "tool_execution_end",
    toolName: "late__echo",
    toolCallId: "pn-ok/1",
    parentToolCallId: "pn-ok",
    isError: false,
    durationMs: 4,
    result: { content: [{ type: "text", text: "hi" }] },
  });
  store.event({
    type: "tool_execution_update",
    toolName: "codemode",
    toolCallId: "pn-ok",
    partialResult: {
      details: {
        calls: [{ id: "pn-ok/1", name: "late__echo", args: '{"msg":"hi"}', status: "ok", durationMs: 1680 }],
      },
    },
  });
  assert.equal(live.calls.length, 1);
  assert.equal(live.counts.ok, 1);
  assert.equal(live.calls[0]!.durationMs, 1680);
});

test("caught pending-namespace /? failures survive live updates, message_end, and session rebuild without duplicates", () => {
  const store = new CodemodeStore();
  store.event(start("pn-fail"));
  const detailsCalls = [
    { id: "pn-fail/?", name: "down__first", args: '{"n":1}', status: "error", durationMs: 120, error: 'Tool "down__first" is not available: down failed to connect: boom' },
    { id: "pn-fail/?", name: "down__second", args: '{"n":2}', status: "error", durationMs: 15, error: 'Tool "down__second" is not available: down failed to connect: boom' },
  ];
  store.event({
    type: "tool_execution_update",
    toolName: "codemode",
    toolCallId: "pn-fail",
    partialResult: { details: { calls: [detailsCalls[0]] } },
  });
  assert.equal(store.get("pn-fail")!.counts.error, 1);

  store.event({
    type: "tool_execution_end",
    toolName: "codemode",
    toolCallId: "pn-fail",
    isError: false,
    durationMs: 145,
    result: {
      content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\ncaught both" }],
      details: { calls: detailsCalls },
    },
  });
  // message_end replays the settled toolResult at priority 3; slot claims must stay idempotent.
  store.message({
    role: "toolResult",
    toolName: "codemode",
    toolCallId: "pn-fail",
    isError: false,
    durationMs: 145,
    content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\ncaught both" }],
    details: { calls: detailsCalls },
  });
  const live = store.get("pn-fail")!;
  assert.equal(live.status, "completed");
  assert.equal(live.calls.length, 2);
  assert.equal(live.counts.error, 2);
  assert.equal(live.failures.size, 2);
  assert.deepEqual(live.calls.map((c) => c.name), ["down__first", "down__second"]);
  assert.match(live.calls[0]!.error ?? "", /down failed to connect/);

  const restored = new CodemodeStore();
  restored.rebuild([
    { role: "assistant", content: [{ type: "toolCall", id: "pn-fail", name: "codemode", arguments: { code: "try { await tools.down.first(); } catch {}" } }] },
    {
      role: "toolResult",
      toolName: "codemode",
      toolCallId: "pn-fail",
      isError: false,
      durationMs: 145,
      content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\ncaught both" }],
      details: { calls: detailsCalls },
    },
  ]);
  const rebuilt = restored.get("pn-fail")!;
  assert.equal(rebuilt.status, "completed");
  assert.equal(rebuilt.calls.length, 2);
  assert.equal(rebuilt.counts.error, 2);
  assert.equal(rebuilt.failures.size, 2);
  assert.deepEqual(rebuilt.calls.map((c) => c.name), ["down__first", "down__second"]);
});

test("concurrent identical-arg pending calls keep both failed /? and real /1 outcomes without misattribution", () => {
  const store = new CodemodeStore();
  store.event(start("pn-race"));
  store.event({
    type: "tool_execution_update",
    toolName: "codemode",
    toolCallId: "pn-race",
    partialResult: {
      details: {
        calls: [
          { id: "pn-race/?", name: "mcp__svc__ping", args: "{}", status: "running" },
          { id: "pn-race/?", name: "mcp__svc__ping", args: "{}", status: "running" },
        ],
      },
    },
  });
  assert.equal(store.get("pn-race")!.calls.length, 2);

  // Real call starts and provisionally claims slot 0, then slot 0 actually fails while slot 1 resolves to pn-race/1.
  store.event({
    type: "tool_execution_start",
    toolName: "mcp__svc__ping",
    toolCallId: "pn-race/1",
    parentToolCallId: "pn-race",
    args: {},
  });
  store.event({
    type: "tool_execution_end",
    toolName: "mcp__svc__ping",
    toolCallId: "pn-race/1",
    parentToolCallId: "pn-race",
    isError: false,
    result: { content: [{ type: "text", text: "pong" }] },
  });
  store.event({
    type: "tool_execution_end",
    toolName: "codemode",
    toolCallId: "pn-race",
    isError: false,
    result: {
      content: [{ type: "text", text: "Script completed\nWall time 0.2 seconds\nOutput:\ndone" }],
      details: {
        calls: [
          { id: "pn-race/?", name: "mcp__svc__ping", args: "{}", status: "error", durationMs: 50, error: "slot 0 failed" },
          { id: "pn-race/1", name: "mcp__svc__ping", args: "{}", status: "ok", durationMs: 120 },
        ],
      },
    },
  });
  const row = store.get("pn-race")!;
  assert.equal(row.calls.length, 2);
  assert.equal(row.counts.ok, 1);
  assert.equal(row.counts.error, 1);
  assert.equal(row.failures.size, 1);
});

test("mixed restoration preserves details.calls start order when a /? failure precedes a real nested call", () => {
  const store = new CodemodeStore();
  store.rebuild([
    { role: "assistant", content: [{ type: "toolCall", id: "mix", name: "codemode", arguments: { code: "try { await tools.docs.search({}); } catch {} await tools.read({ path: 'a.ts' });" } }] },
    {
      role: "toolResult",
      toolCallId: "mix",
      toolName: "codemode",
      isError: false,
      content: [{ type: "text", text: "Script completed\nWall time 0.2 seconds\nOutput:\nok" }],
      nestedCalls: {
        complete: true,
        calls: [
          { id: "mix/1", name: "read", status: "ok", arguments: { path: "a.ts" } },
          { id: "mix/1/1", name: "inner", status: "ok", arguments: {} },
        ],
      },
      details: {
        calls: [
          { id: "mix/?", name: "docs__search", args: '{"q":"pi"}', status: "error", durationMs: 80, error: "docs failed" },
          { id: "mix/1", name: "read", args: '{"path":"a.ts"}', status: "ok", durationMs: 12 },
        ],
      },
    },
  ]);
  const row = store.get("mix")!;
  assert.deepEqual(row.calls.map((c) => c.name), ["docs__search", "read", "inner"]);
  assert.deepEqual((row.children.get("mix") ?? []).map((c) => c.name), ["docs__search", "read"]);
  assert.equal(row.calls[1]!.args.path, "a.ts");
  assert.equal(row.calls[2]!.parentId, "mix/1");
  assert.equal(row.calls[2]!.depth, 1);
});
