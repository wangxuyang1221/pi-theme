import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRoot = fileURLToPath(new URL("..", import.meta.url));
const SINGLE_SEGMENT_NAME = /^[a-z0-9][a-z0-9._-]*$/i;

function assertSafeSegment(value, label) {
  assert.ok(
    typeof value === "string" && SINGLE_SEGMENT_NAME.test(value) && value !== "." && value !== ".." && !value.includes(".."),
    `${label} must be a single safe directory/file segment in config/plugins.json; got ${JSON.stringify(value)}`,
  );
}

/** Load and validate the declarative plugin release registry from `config/plugins.json`. */
export function loadPluginRegistry(root = defaultRoot) {
  const registryPath = resolve(root, "config/plugins.json");
  const parsed = JSON.parse(readFileSync(registryPath, "utf8"));
  assert.ok(Array.isArray(parsed) && parsed.length > 0, "config/plugins.json must contain a non-empty array of plugins");
  const seen = new Set();
  for (const entry of parsed) {
    assert.ok(entry && typeof entry === "object", "config/plugins.json entries must be objects");
    assertSafeSegment(entry.name, "plugin name");
    if (entry.theme !== null) {
      assertSafeSegment(entry.theme, `theme name for ${entry.name}`);
    }
    assert.ok(!seen.has(entry.name), `Duplicate plugin in config/plugins.json: ${entry.name}`);
    seen.add(entry.name);
  }
  return parsed;
}
