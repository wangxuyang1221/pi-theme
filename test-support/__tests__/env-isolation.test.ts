import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "vitest";
import { createTestEnvironment } from "../environment.mjs";
import { withEnv } from "../env.js";

test("createTestEnvironment isolates parent NO_COLOR and FORCE_COLOR switches", () => {
  withEnv({ NO_COLOR: "1", FORCE_COLOR: "0" }, () => {
    const isolated = createTestEnvironment("env-isolation");
    try {
      const env: Record<string, string | undefined> = isolated.env;
      assert.equal(env.NO_COLOR, undefined, "parent NO_COLOR must not leak into isolated test env");
      assert.equal(env.FORCE_COLOR, undefined, "parent FORCE_COLOR must not leak into isolated test env");
    } finally {
      rmSync(isolated.directory, { recursive: true, force: true });
    }
  });
});

test("withEnv restores environment variables even after an exception in the same worker", () => {
  const prior = process.env.NO_COLOR;
  assert.throws(() => {
    withEnv({ NO_COLOR: "1", CODEX_REDUCED_MOTION: "1" }, () => {
      assert.equal(process.env.NO_COLOR, "1");
      assert.equal(process.env.CODEX_REDUCED_MOTION, "1");
      throw new Error("simulated test failure");
    });
  }, /simulated test failure/);
  assert.equal(process.env.NO_COLOR, prior);
  assert.equal(process.env.CODEX_REDUCED_MOTION, undefined);
});
