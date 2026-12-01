import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPluginRegistry } from "./plugins.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const tsc = resolve(root, "node_modules/typescript/bin/tsc");
const projects = [
  "shared/ui/tsconfig.json",
  ...loadPluginRegistry(root).map(({ name }) => `extensions/${name}/tsconfig.json`),
];

for (const project of projects) {
  execFileSync(process.execPath, [tsc, "-p", resolve(root, project)], { stdio: "inherit" });
}
