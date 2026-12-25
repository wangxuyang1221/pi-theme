import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as esbuild from "esbuild";

const pkgDir = resolve(process.argv[2] ?? process.cwd());
const srcDir = join(pkgDir, "src");
const distDir = join(pkgDir, "dist");
const entryFile = join(srcDir, "index.ts");
const deferredFile = join(srcDir, "deferred.ts");
const deferredEntryFile = join(srcDir, "deferred-entry.ts");

const hasDeferred = existsSync(deferredFile);
if (hasDeferred && !existsSync(deferredEntryFile)) {
  throw new Error(`Missing src/deferred-entry.ts required for src/deferred.ts in ${pkgDir}`);
}

/** Wrap esbuild CJS output so host packages are injected from the ESM shim instead of native require(). */
function wrapCjsModule(code, withChunkLoader) {
  const params = withChunkLoader
    ? "__piHost,__baseRequire,__loadChunk,__filename,__dirname"
    : "__piHost,__baseRequire,__filename,__dirname";
  return [
    `module.exports=function(${params}){`,
    "const require=(id)=>Object.prototype.hasOwnProperty.call(__piHost,id)?__piHost[id]:__baseRequire(id);",
    "const module={exports:{}};",
    "const exports=module.exports;",
    code,
    "return module.exports;",
    "};\n",
  ].join("\n");
}

function collectExternalHosts(metafile) {
  const hosts = new Set();
  for (const output of Object.values(metafile.outputs)) {
    for (const imp of output.imports) {
      if (imp.external && !imp.path.startsWith("node:")) {
        hosts.add(imp.path);
      }
    }
  }
  return hosts;
}

const commonOptions = {
  bundle: true,
  minify: true,
  platform: "node",
  format: "cjs",
  packages: "external",
  target: "node22",
  write: false,
  metafile: true,
};

const runtimePlugins = [];
if (hasDeferred) {
  const normalizedDeferredEntry = deferredEntryFile.replaceAll("\\", "/");
  runtimePlugins.push({
    name: "lazy-deferred-chunk",
    setup(build) {
      build.onLoad({ filter: /deferred-entry\.ts$/ }, (args) => {
        if (args.path.replaceAll("\\", "/") !== normalizedDeferredEntry) {
          return undefined;
        }
        return {
          contents: 'let __c;export function loadDeferred(){return __c??(__c=__loadChunk("./deferred.cjs"));}\n',
          loader: "js",
        };
      });
    },
  });
}

const runtimeBuild = await esbuild.build({
  ...commonOptions,
  entryPoints: [entryFile],
  outfile: join(distDir, "runtime.cjs"),
  plugins: runtimePlugins,
});

// esbuild only populates metafile.outputs[].exports for ESM outputs; collect exact
// entry exports (including re-exports) so dist/index.js preserves every named export.
const exportProbe = await esbuild.build({
  ...commonOptions,
  format: "esm",
  minify: false,
  entryPoints: [entryFile],
  outfile: join(distDir, "runtime.exports-probe.mjs"),
  plugins: runtimePlugins,
});

const hosts = collectExternalHosts(runtimeBuild.metafile);
let deferredBuild;
if (hasDeferred) {
  deferredBuild = await esbuild.build({
    ...commonOptions,
    entryPoints: [deferredFile],
    outfile: join(distDir, "deferred.cjs"),
  });
  for (const host of collectExternalHosts(deferredBuild.metafile)) {
    hosts.add(host);
  }
}

const exportProbeOutputs = Object.values(exportProbe.metafile.outputs);
const namedExports = (exportProbeOutputs[0]?.exports ?? [])
  .filter((name) => name !== "default" && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name))
  .sort();

const sortedHosts = [...hosts].sort();
const hostImports = sortedHosts.map((specifier, index) => `import * as __h${index} from ${JSON.stringify(specifier)};`);
const hostEntries = sortedHosts.map((specifier, index) => `${JSON.stringify(specifier)}: __h${index}`);

const shimLines = [
  'import { createRequire } from "node:module";',
  'import { dirname } from "node:path";',
  'import { fileURLToPath } from "node:url";',
  ...hostImports,
  "const __file = fileURLToPath(import.meta.url);",
  "const __dir = dirname(__file);",
  "const __req = createRequire(import.meta.url);",
  `const __host = { ${hostEntries.join(", ")} };`,
];

if (hasDeferred) {
  shimLines.push(
    "const __chunks = Object.create(null);",
    "const __loadChunk = (id) => __chunks[id] ?? (__chunks[id] = __req(id)(__host, __req, __file, __dir));",
    'const __mod = __req("./runtime.cjs")(__host, __req, __loadChunk, __file, __dir);',
  );
} else {
  shimLines.push('const __mod = __req("./runtime.cjs")(__host, __req, __file, __dir);');
}

shimLines.push("export default __mod.default;");
for (const exportName of namedExports) {
  shimLines.push(`export const ${exportName} = __mod.${exportName};`);
}

mkdirSync(distDir, { recursive: true });
// Keep dist/ typeless so Pi's jiti resolves embedded virtual host modules and caches the tiny ESM shim.
writeFileSync(join(distDir, "package.json"), "{}\n", "utf8");
writeFileSync(join(distDir, "index.js"), `${shimLines.join("\n")}\n`, "utf8");
writeFileSync(join(distDir, "runtime.cjs"), wrapCjsModule(runtimeBuild.outputFiles[0].text, hasDeferred), "utf8");
if (deferredBuild) {
  writeFileSync(join(distDir, "deferred.cjs"), wrapCjsModule(deferredBuild.outputFiles[0].text, false), "utf8");
}
