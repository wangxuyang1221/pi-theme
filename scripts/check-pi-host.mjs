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
  for (const method of ["getVisualLayout", "tryTriggerAutocomplete", "renderTopBorder", "renderBottomBorder"]) {
    assert.equal(typeof Editor.prototype[method], "function", `Expected pi-tui Editor.prototype.${method}`);
  }
  const probeEditor = new Editor(
    { requestRender() {}, terminal: { rows: 24, columns: 40 } },
    { borderColor: text => text, selectList: { selectedPrefix: text => text, selectedText: text => text, description: text => text, scrollInfo: text => text, noMatch: text => text } },
    { paddingX: 1 },
  );
  const probeLines = ["", "先用 $tiny-audit 测试 e\u0301 和 wrap-check", "tail"];
  probeEditor.setText(probeLines.join("\n"));
  probeEditor.render(20);
  const probeLayout = probeEditor.getVisualLayout(probeEditor.lastWidth);
  assert.ok(probeLayout && Array.isArray(probeLayout.rows) && probeLayout.rows.length >= 4, "Expected real Editor.getVisualLayout(lastWidth).rows to wrap multiline text");
  assert.equal(probeEditor.getVisualLayout(probeEditor.lastWidth), probeLayout, "Expected getVisualLayout to reuse cached layout without mutation");
  for (const row of probeLayout.rows) {
    assert.ok(Number.isInteger(row.logicalLine) && row.logicalLine >= 0 && row.logicalLine < probeLines.length);
    assert.ok(Number.isInteger(row.startCol) && row.startCol >= 0);
    assert.ok(Number.isInteger(row.length) && row.length >= 0);
    assert.equal(probeLines[row.logicalLine].slice(row.startCol, row.startCol + row.length), row.text);
  }
  const expectedPeerVersion = host.versions["pi-coding-agent"];
  const rootManifest = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  for (const pkgName of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"]) {
    assert.equal(rootManifest.devDependencies?.[pkgName], expectedPeerVersion, `Root devDependencies.${pkgName} must pin ${expectedPeerVersion}`);
  }
  const firstRunSettings = JSON.parse(readFileSync(resolve("test-support/fixtures/host-first-run-settings.json"), "utf8"));
  assert.deepEqual(Object.keys(firstRunSettings), ["radiusIntroShown"], "host-first-run-settings.json must contain only radiusIntroShown");
  assert.equal(SettingsManager.inMemory({}).getRadiusIntroShown(), false, "Default in-memory settings must report radiusIntroShown=false");
  assert.equal(SettingsManager.inMemory(firstRunSettings).getRadiusIntroShown(), true, "Seeded in-memory settings must report radiusIntroShown=true");

  const workspaceYaml = readFileSync(resolve("pnpm-workspace.yaml"), "utf8");
  const excludeBlockMatch = workspaceYaml.match(/^minimumReleaseAgeExclude:\r?\n((?:[ \t]+-[^\r\n]*\r?\n?)*)/m);
  assert.ok(excludeBlockMatch, "pnpm-workspace.yaml must define minimumReleaseAgeExclude");
  const excludeEntries = excludeBlockMatch[1]
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.startsWith("-"))
    .map(line => line.slice(1).trim().replace(/^['"]|['"]$/g, ""));
  const expectedAllowlist = [
    "pi-agent-core",
    "pi-ai",
    "pi-codemode",
    "pi-coding-agent",
    "pi-mcp",
    "pi-schema",
    "pi-telemetry",
    "pi-tui",
  ].map(name => `@earendil-works/${name}@${expectedPeerVersion}`);
  assert.deepEqual(
    [...excludeEntries].sort(),
    [...expectedAllowlist].sort(),
    `pnpm-workspace.yaml minimumReleaseAgeExclude must exactly match all 8 @earendil-works/pi-*@${expectedPeerVersion} packages`,
  );

  const { builtInExtensions } = await import(pathToFileURL(join(host.root, "dist/extensions/index.js")).href);
  const registry = loadPluginRegistry();
  const distPathsByPlugin = new Map();
  for (const { name: plugin } of registry) {
    const root = resolve("extensions", plugin);
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    for (const pkgName of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"]) {
      assert.equal(manifest.peerDependencies?.[pkgName], expectedPeerVersion, `${plugin} peerDependencies.${pkgName} must pin ${expectedPeerVersion}`);
    }
    assert.equal(manifest.pi.extensions.length, 1);
    distPathsByPlugin.set(plugin, manifest.pi.extensions.map(entry => resolve(root, entry)));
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

  const companionPlugins = registry.filter(entry => entry.theme === null).map(entry => entry.name);
  for (const { name: uiPlugin } of registry.filter(entry => entry.theme !== null)) {
    const composedPlugins = [uiPlugin, ...companionPlugins];
    const composedPaths = composedPlugins.flatMap(name => distPathsByPlugin.get(name) ?? []);
    const loader = new DefaultResourceLoader({ cwd: directory, agentDir: join(directory, "agent"),
      settingsManager: SettingsManager.inMemory(firstRunSettings), noExtensions: true, noSkills: true, noThemes: true,
      noContextFiles: true, noPromptTemplates: true,
      additionalExtensionPaths: ["builtin:mcp", "builtin:codemode", "builtin:tool-search", ...composedPaths],
      extensionFactories: builtInExtensions });
    await loader.reload();
    const result = loader.getExtensions();
    assert.deepEqual(result.errors, [], `${uiPlugin} composition load errors`);
    assert.deepEqual(result.warnings, [], `${uiPlugin} composition load warnings`);
    for (const entry of composedPaths) {
      assert.equal(result.extensions.filter(extension => extension.path === entry).length, 1, `Expected ${entry} loaded once in ${uiPlugin} composition`);
    }
    for (const name of ["builtin:mcp", "builtin:codemode", "builtin:tool-search"]) {
      assert.equal(result.extensions.filter(extension => extension.path === name).length, 1, `Expected ${name} loaded once in ${uiPlugin} composition`);
    }
    const seenCommands = new Set();
    for (const extension of result.extensions) {
      for (const commandName of extension.commands?.keys() ?? []) {
        assert.equal(seenCommands.has(commandName), false, `Duplicate command "${commandName}" in ${uiPlugin} composition`);
        seenCommands.add(commandName);
      }
    }
    console.log(JSON.stringify({ ...host, composition: composedPlugins, variant: "dist", extensions: composedPaths.length, commands: seenCommands.size, loadErrors: 0 }));
  }
} finally {
  for (const key of Object.keys(process.env)) if (!(key in inherited)) delete process.env[key];
  Object.assign(process.env, inherited);
  rmSync(directory, { recursive: true, force: true });
}
