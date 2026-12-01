import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertSafePublishedPath } from "./package-paths.mjs";
import { loadPluginRegistry } from "./plugins.mjs";

const defaultRoot = fileURLToPath(new URL("..", import.meta.url));

/** Verify every registered plugin matches `config/plugins.json` and `extensions/*` on disk. */
export async function verifyPackages(root = defaultRoot) {
  const plugins = loadPluginRegistry(root);
  const discovered = readdirSync(join(root, "extensions"), { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
  const expected = plugins.map(entry => entry.name).sort();
  assert.deepEqual(
    discovered,
    expected,
    `extensions/* directories (${discovered.join(", ")}) must match config/plugins.json (${expected.join(", ")})`,
  );

  for (const { name, theme } of plugins) {
    const dir = join(root, "extensions", name);
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    const entry = "dist/index.js";
    assert.equal(pkg.name, name);
    if (theme === null) {
      assert.deepEqual(pkg.pi, { extensions: [`./${entry}`] });
      assert.deepEqual(pkg.files, [entry]);
      for (const file of pkg.files) assertSafePublishedPath(file);
      assert.equal(typeof (await import(pathToFileURL(join(dir, entry)).href)).default, "function");
      console.log(`Verified ${name} extension entry (theme-less).`);
    } else {
      const palette = `themes/${theme}.json`;
      assert.deepEqual(pkg.pi, { extensions: [`./${entry}`], themes: [`./${palette}`] });
      assert.deepEqual(pkg.files, [entry, palette]);
      for (const file of pkg.files) assertSafePublishedPath(file);
      assert.equal(typeof (await import(pathToFileURL(join(dir, entry)).href)).default, "function");
      assert.equal(JSON.parse(await readFile(join(dir, palette), "utf8")).name, theme);
      console.log(`Verified ${name} entry and ${theme} theme.`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await verifyPackages();
}
