// Isolate credentials and color settings before the first import of Pi or chalk.
import { rmSync } from "node:fs";
import { createTestEnvironment } from "../test-support/environment.mjs";

const { directory, env } = createTestEnvironment("bench-theme");
process.env = env;
process.on("exit", () => rmSync(directory, { recursive: true, force: true }));
