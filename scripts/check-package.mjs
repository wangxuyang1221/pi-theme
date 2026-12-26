import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { loadPluginRegistry } from "./plugins.mjs";

const defaultRoot = fileURLToPath(new URL("..", import.meta.url));
const forbiddenPublishedDirNames = new Set([
  "__tests__", "test", "tests", "fixture", "fixtures", "log", "logs",
]);

/** Reject test fixtures and logs regardless of their parent directory. */
function assertSafePublishedPath(relativePath) {
  const normalized = relativePath.replaceAll("\\", "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some(segment => forbiddenPublishedDirNames.has(segment.toLowerCase()))) {
    throw new Error(`Test fixture or log path must not be published: ${normalized}`);
  }
  const basename = segments.at(-1) ?? "";
  if (/\.(?:log|jsonl|ndjson)(?:\.|$)/i.test(basename) || /(?:^|[._-])fixtures?(?:[._-]|$)/i.test(basename)) {
    throw new Error(`Test fixture or log file must not be published: ${normalized}`);
  }
}

async function expectedSourceExports(entryPath) {
  const probe = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    format: "esm",
    platform: "node",
    packages: "external",
    target: "node22",
    write: false,
    metafile: true,
  });
  const outputs = Object.values(probe.metafile.outputs);
  return (outputs[0]?.exports ?? []).slice().sort();
}

function listRelativeFiles(rootDir, prefix) {
  const results = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(...listRelativeFiles(join(rootDir, entry.name), rel));
    } else {
      results.push(rel);
    }
  }
  return results.sort();
}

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
    const hasDeferred = existsSync(join(dir, "src/deferred.ts"));
    const expectedDistFiles = hasDeferred
      ? ["dist/index.js", "dist/package.json", "dist/runtime.cjs", "dist/deferred.cjs"]
      : ["dist/index.js", "dist/package.json", "dist/runtime.cjs"];
    const actualDistFiles = listRelativeFiles(join(dir, "dist"), "dist");

    assert.equal(pkg.name, name);
    assert.deepEqual(
      actualDistFiles,
      [...expectedDistFiles].sort(),
      `${name} dist/ contents (${actualDistFiles.join(", ")}) must exactly match expected build outputs`,
    );

    const distPkg = JSON.parse(await readFile(join(dir, "dist/package.json"), "utf8"));
    assert.deepEqual(distPkg, {}, `${name} dist/package.json must stay typeless ({}) so Pi jiti uses virtual host modules`);

    const expectedFiles = theme === null ? expectedDistFiles : [...expectedDistFiles, `themes/${theme}.json`];
    assert.deepEqual(pkg.files, expectedFiles);
    for (const file of pkg.files) {
      assertSafePublishedPath(file);
      assert.equal(existsSync(join(dir, file)), true, `${name} published file missing: ${file}`);
    }

    const imported = await import(pathToFileURL(join(dir, entry)).href);
    assert.equal(typeof imported.default, "function");
    const srcEntry = join(dir, "src/index.ts");
    if (existsSync(srcEntry)) {
      const expectedExports = await expectedSourceExports(srcEntry);
      const actualExports = Object.keys(imported).sort();
      assert.deepEqual(
        actualExports,
        expectedExports,
        `${name} dist/index.js exports (${actualExports.join(", ")}) must match src/index.ts (${expectedExports.join(", ")})`,
      );
      for (const exportName of expectedExports) {
        assert.notEqual(imported[exportName], undefined, `${name} export "${exportName}" must be defined`);
      }
    }

    if (theme === null) {
      assert.deepEqual(pkg.pi, { extensions: [`./${entry}`] });
      console.log(`Verified ${name} extension entry (theme-less).`);
    } else {
      const palette = `themes/${theme}.json`;
      assert.deepEqual(pkg.pi, { extensions: [`./${entry}`], themes: [`./${palette}`] });
      assert.equal(JSON.parse(await readFile(join(dir, palette), "utf8")).name, theme);
      console.log(`Verified ${name} entry and ${theme} theme.`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await verifyPackages();
}
