import { rm } from "node:fs/promises";
import { loadPluginRegistry } from "./plugins.mjs";

for (const { name: plugin } of loadPluginRegistry()) {
  await rm(new URL(`../extensions/${plugin}/dist/`, import.meta.url), { recursive: true, force: true });
}
