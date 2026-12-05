import assert from "node:assert/strict";
import { readFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { inspectPiHost } from "./pi-host.mjs";
import { loadPluginRegistry } from "./plugins.mjs";

const host = inspectPiHost();
mkdirSync(resolve(".tmp"), { recursive: true });
const directory = mkdtempSync(resolve(".tmp/pi-host-check-"));
const inherited = { ...process.env };
try {
  Object.assign(process.env, { HOME: directory, USERPROFILE: directory, PI_CODING_AGENT_DIR: join(directory, "agent"),
    XDG_CACHE_HOME: join(directory, "cache"), XDG_CONFIG_HOME: join(directory, "config"),
    XDG_DATA_HOME: join(directory, "data"), XDG_STATE_HOME: join(directory, "state"),
    APPDATA: join(directory, "config"), LOCALAPPDATA: join(directory, "cache"),
    TMPDIR: directory, TMP: directory, TEMP: directory, PI_OFFLINE: "1" });
  const { DefaultResourceLoader, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const { Editor } = await import("@earendil-works/pi-tui");
  for (const method of ["buildVisualLineMap", "tryTriggerAutocomplete", "renderTopBorder", "renderBottomBorder"]) {
    assert.equal(typeof Editor.prototype[method], "function", `Expected pi-tui Editor.prototype.${method}`);
  }
  const expectedPeerVersion = host.versions["pi-coding-agent"];
  const rootManifest = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  for (const pkgName of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"]) {
    assert.equal(rootManifest.devDependencies?.[pkgName], expectedPeerVersion, `Root devDependencies.${pkgName} must pin ${expectedPeerVersion}`);
  }
  const { builtInExtensions } = await import(pathToFileURL(join(host.root, "dist/extensions/index.js")).href);
  for (const { name: plugin } of loadPluginRegistry()) {
    const root = resolve("extensions", plugin);
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    for (const pkgName of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"]) {
      assert.equal(manifest.peerDependencies?.[pkgName], expectedPeerVersion, `${plugin} peerDependencies.${pkgName} must pin ${expectedPeerVersion}`);
    }
    assert.equal(manifest.pi.extensions.length, 1);
    for (const variant of ["source", "dist"]) {
      const paths = manifest.pi.extensions.map(entry => resolve(root, variant === "source"
        ? entry.replace("/dist/", "/src/").replace(/\.js$/, ".ts") : entry));
      const loader = new DefaultResourceLoader({ cwd: directory, agentDir: join(directory, "agent"),
        settingsManager: SettingsManager.inMemory(), noExtensions: true, noSkills: true, noThemes: true,
        noContextFiles: true, noPromptTemplates: true,
        additionalExtensionPaths: ["builtin:mcp", "builtin:codemode", "builtin:tool-search", ...paths],
        extensionFactories: builtInExtensions });
      await loader.reload();
      const result = loader.getExtensions();
      assert.deepEqual(result.errors, []);
      for (const entry of paths) assert.equal(result.extensions.filter(extension => extension.path === entry).length, 1);
      for (const name of ["builtin:mcp", "builtin:codemode", "builtin:tool-search"]) {
        assert.equal(result.extensions.filter(extension => extension.path === name).length, 1);
      }
      assert.deepEqual(result.warnings, []);
      console.log(JSON.stringify({ ...host, plugin, variant, extensions: paths.length, loadErrors: 0 }));
    }
  }
} finally {
  for (const key of Object.keys(process.env)) if (!(key in inherited)) delete process.env[key];
  Object.assign(process.env, inherited);
  rmSync(directory, { recursive: true, force: true });
}
