import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRoot = fileURLToPath(new URL("..", import.meta.url));

/** Load the declarative plugin release registry from `config/plugins.json`. */
export function loadPluginRegistry(root = defaultRoot) {
  const registryPath = resolve(root, "config/plugins.json");
  const parsed = JSON.parse(readFileSync(registryPath, "utf8"));
  assert.ok(Array.isArray(parsed) && parsed.length > 0, "config/plugins.json must contain a non-empty array of plugins");
  const seen = new Set();
  for (const entry of parsed) {
    assert.ok(entry && typeof entry === "object", "config/plugins.json entries must be objects");
    assert.ok(typeof entry.name === "string" && entry.name.length > 0, "config/plugins.json entry missing valid name");
    assert.ok(typeof entry.theme === "string" && entry.theme.length > 0, `config/plugins.json entry ${entry.name} missing valid theme`);
    assert.ok(!seen.has(entry.name), `Duplicate plugin in config/plugins.json: ${entry.name}`);
    seen.add(entry.name);
  }
  return parsed;
}
