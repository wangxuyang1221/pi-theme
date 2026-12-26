import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

const { visibleWidthMock } = vi.hoisted(() => ({ visibleWidthMock: vi.fn() }));
vi.mock("@earendil-works/pi-tui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-tui")>();
  return { ...actual, visibleWidth(text: string) {
    visibleWidthMock(text);
    return actual.visibleWidth(text);
  } };
});

import {
  fitToWidth,
  formatHomePath,
  normalizeOutputPad,
  normalizeWidth,
  padOutputLines,
  paintBackground,
  resolveOutputPad,
} from "../../../shared/ui/layout.js";

test("fitToWidth handles ANSI text and wide graphemes", () => {
  const styled = `\x1b[36m状态 ok\x1b[39m`;
  const fitted = fitToWidth(styled, 8, { pad: true });

  assert.equal(visibleWidth(fitted), 8);
  assert.match(stripTerminalSequences(fitted), /^状态 ok\s+$/u);
  assert.equal(visibleWidth(fitToWidth("abcdef", 4)), 4);
  assert.equal(fitToWidth("ignored", 0), "");
});

test("fitToWidth delegates padding without measuring the fitted string again", () => {
  visibleWidthMock.mockClear();
  const line = fitToWidth("\x1b[36m状态 ok\x1b[39m", 10, { pad: true });
  assert.equal(visibleWidthMock.mock.calls.length, 0);
  assert.equal(visibleWidth(line), 10);
});

test("paintBackground restores background and requested modifiers after full SGR resets", () => {
  const background = "\x1b[48;2;72;72;72m";
  const modifier = "\x1b[2m";
  const rendered = paintBackground(`a\x1b[0mb`, 6, background, modifier);

  assert.equal(visibleWidth(rendered), 6);
  assert.ok(rendered.startsWith(background));
  assert.ok(rendered.includes(`\x1b[0m${background}${modifier}`));
  assert.ok(rendered.endsWith("\x1b[49m"));
});

test("formatHomePath contracts exact and nested home paths without matching sibling prefixes", () => {
  assert.equal(formatHomePath("/Users/pi/Code/app", "/Users/pi"), "~/Code/app");
  assert.equal(formatHomePath("/Users/pilot/app", "/Users/pi"), "/Users/pilot/app");
  assert.equal(formatHomePath("/Users/pi", "/Users/pi"), "~");
});

test("outputPad helpers clamp invalid inputs and drop padding on narrow widths", () => {
  assert.equal(normalizeWidth(-5), 0);
  assert.equal(normalizeOutputPad(undefined), 0);
  assert.equal(normalizeOutputPad(-2), 0);
  assert.equal(normalizeOutputPad(Number.NaN), 0);
  assert.equal(normalizeOutputPad(1.9), 1);
  assert.equal(resolveOutputPad(0, 1), 0);
  assert.equal(resolveOutputPad(2, 1), 0);
  assert.equal(resolveOutputPad(3, 1), 1);
  assert.deepEqual(padOutputLines(["alpha", "", "beta"], 10, 1), [" alpha", "", " beta"]);
  assert.deepEqual(padOutputLines(["alpha", "", "beta"], 10, 0), ["alpha", "", "beta"]);
  assert.deepEqual(padOutputLines(["a"], 2, 1), ["a"]);
});
