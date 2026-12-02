import { codexTools } from "../src/tools.js";
import assert from "node:assert/strict";
import { test, vi } from "vitest";
import type { ExtensionAPI, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { registerCodemodeUi } from "../../../shared/ui/codemode.js";

const theme = { bg: (_name: string, value: string) => value, fg: (_name: string, value: string) => value, bold: (value: string) => value } as Theme;
const CHILDREN = 16;

function harness(nativeRenderers: ReadonlyMap<string, ToolRenderers>) {
  const handlers = new Map<string, Array<(event: unknown, context: unknown) => void>>();
  let resolve: (name: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined;
  const pi = {
    registerTool: vi.fn(),
    registerToolRenderer: (resolver: typeof resolve) => { resolve = resolver; },
    registerCommand() {},
    on: (name: string, handler: (event: unknown, context: unknown) => void) => { const list = handlers.get(name) ?? []; list.push(handler); handlers.set(name, list); },
  };
  const ctx = { mode: "tui", cwd: "/repo", sessionManager: { buildContextEntries: () => [] }, ui: { notify: vi.fn() } };
  registerCodemodeUi(pi as unknown as ExtensionAPI, { nativeRenderers, layout: codexTools });
  const renderer = resolve!("codemode", () => undefined)!;
  const emit = (name: string, event: object) => { for (const handler of handlers.get(name) ?? []) handler({ type: name, ...event }, ctx); };
  return { renderer, emit };
}

test("fresh host context with identical hints reuses unchanged child renders, while rebinding expand invalidates every child", () => {
  let builds = 0;
  const mutation: ToolRenderers = {
    renderCall(_args, _theme, context) {
      builds++;
      return new Text(`call ${(context as typeof context & { keyText(key: "app.tools.expand"): string }).keyText("app.tools.expand")}`);
    },
    renderResult(_result, _options, _theme, context) {
      return new Text((context as typeof context & { keyHint(key: "app.tools.expand", description: string): string }).keyHint("app.tools.expand", "edit detail"));
    },
  };
  const h = harness(new Map([["edit", mutation]]));
  let bound = "f3";
  const state = {};
  // The host hands every update a new context wrapper with new helper closures.
  const freshContext = () => ({
    toolCallId: "p", args: { code: "await tools.edit({})" }, state, cwd: "/repo", expanded: true, outputPad: 0, invalidate() {},
    keyText: (key: string) => key === "app.tools.expand" ? bound : "",
    keyHint: (key: string, description: string) => `${key === "app.tools.expand" ? bound : ""} ${description}`,
  });
  const rowView = h.renderer.renderCall!({}, theme, freshContext() as never);
  h.emit("tool_execution_start", { toolCallId: "p", toolName: "codemode" });
  for (let i = 0; i < CHILDREN; i++) {
    h.emit("tool_execution_start", { toolCallId: `p/${i}`, parentToolCallId: "p", toolName: "edit", args: { path: `file-${i}.ts` } });
    if (i !== 7) h.emit("tool_execution_end", { toolCallId: `p/${i}`, parentToolCallId: "p", toolName: "edit", isError: false, result: { content: [{ type: "text", text: `ok ${i}` }] } });
  }
  const first = rowView.render(120);
  assert.equal(builds, CHILDREN - 1);
  assert.match(first.join("\n"), /f3 edit detail/);
  assert.equal(rowView.render(120), first, "steady render returns the same padded array");

  h.renderer.renderCall!({}, theme, freshContext() as never);
  h.emit("tool_execution_end", { toolCallId: "p/7", parentToolCallId: "p", toolName: "edit", isError: false, result: { content: [{ type: "text", text: "ok 7" }] } });
  const updated = rowView.render(120);
  assert.equal(builds, CHILDREN, "only the updated child is rebuilt");
  assert.notEqual(updated, first);
  assert.equal(updated.filter(line => line.includes("f3 edit detail")).length, CHILDREN);

  h.renderer.renderCall!({}, theme, freshContext() as never);
  assert.equal(rowView.render(120), updated, "fresh context alone keeps the cached tree");
  assert.equal(builds, CHILDREN);

  bound = "f9";
  h.renderer.renderCall!({}, theme, freshContext() as never);
  const rebound = rowView.render(120).join("\n");
  assert.equal(builds, CHILDREN * 2, "rebinding expand rebuilds every child");
  assert.match(rebound, /f9 edit detail/);
  assert.doesNotMatch(rebound, /f3/);
});

test("row padding cache follows width and output pad changes", () => {
  const h = harness(new Map());
  const context = { toolCallId: "p", args: { code: "text(1)" }, state: {}, cwd: "/repo", expanded: false, outputPad: 1, invalidate() {} };
  const rowView = h.renderer.renderCall!(context.args, theme, context as never);
  h.emit("tool_execution_start", { toolCallId: "p", toolName: "codemode", args: context.args });
  h.emit("tool_execution_end", { toolCallId: "p", toolName: "codemode", isError: false, result: { content: [{ type: "text", text: "ok" }] } });
  const padded = rowView.render(80);
  assert.equal(rowView.render(80), padded);
  assert.ok(padded.every(line => line === "" || line.startsWith(" ")));
  const narrow = rowView.render(60);
  assert.notEqual(narrow, padded);
  h.renderer.renderCall!(context.args, theme, { ...context, outputPad: 0 } as never);
  const unpadded = rowView.render(80);
  assert.notEqual(unpadded, padded);
  assert.ok(unpadded[0]!.startsWith("▸ Codemode"));
  rowView.invalidate();
  const afterInvalidate = rowView.render(80);
  assert.notEqual(afterInvalidate, unpadded);
  assert.deepEqual(afterInvalidate, unpadded);
});
