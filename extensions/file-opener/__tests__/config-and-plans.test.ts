import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compileSettings, extractSuffixes, loadConfig, matchEditor, parseConfig } from "../src/config.js";
import type { FileInfo, Reference } from "../src/model.js";
import { createOpenPlan } from "../src/plans.js";

function makeFile(real: string, access: "view" | "editorOnly" = "view"): FileInfo {
  return {
    absolute: real,
    real,
    id: { dev: 1n, ino: 10n, mtimeNs: 100n, size: 50n },
    access,
  };
}

describe("file-opener config and plans", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-file-opener-cfg-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("loads zero-config defaults cleanly when config file is absent", async () => {
    const res = await loadConfig(join(dir, "missing.json"), "darwin", 1);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.present).toBe(false);
    expect(res.value.defaultEditor).toBe("system");
    expect(matchEditor("/repo/README.md", res.value, "darwin")).toEqual({ id: "system", kind: "system" });
  });

  it("enforces strict config validation and rejects shells, eval flags, and bad URI schemes", () => {
    expect(parseConfig({ version: 2 }, "darwin").ok).toBe(false);
    expect(parseConfig({ version: 1, extra: true }, "darwin").ok).toBe(false);
    expect(parseConfig({ version: 1, defaultEditor: "nonexistent" }, "darwin").ok).toBe(false);
    expect(parseConfig({ version: 1, associations: { ".TS": "cursor", ".ts": "vscode" } }, "darwin").ok).toBe(false);
    expect(parseConfig({
      version: 1,
      editors: { cursor: { uri: { file: "x://open?file={file}" } } },
    }, "darwin").ok).toBe(false);

    // Shell interpreter rejected
    expect(parseConfig({
      version: 1,
      editors: {
        bad: {
          command: { executable: "/bin/sh", args: { file: ["{file}"] } },
        },
      },
    }, "darwin").ok).toBe(false);

    // Eval flag rejected
    expect(parseConfig({
      version: 1,
      editors: {
        bad: {
          command: { executable: "/opt/myedit/bin/myedit", args: { file: ["-c", "{file}"] } },
        },
      },
    }, "darwin").ok).toBe(false);

    // Blocked URI scheme rejected
    expect(parseConfig({
      version: 1,
      editors: {
        bad: {
          uri: { file: "javascript://host?file={file}" },
        },
      },
    }, "darwin").ok).toBe(false);
  });

  it("applies longest-suffix association > defaultEditor > system precedence", () => {
    const parsed = parseConfig({
      version: 1,
      defaultEditor: "vscode",
      associations: {
        ".ts": "cursor",
        ".d.ts": "zed",
        ".md": "system",
      },
    }, "darwin");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const settings = compileSettings(parsed.value, "/cfg.json", 1, true);
    expect(matchEditor("/repo/types.d.ts", settings, "darwin").id).toBe("zed");
    expect(matchEditor("/repo/main.ts", settings, "darwin").id).toBe("cursor");
    expect(matchEditor("/repo/README.md", settings, "darwin").id).toBe("system");
    expect(matchEditor("/repo/config.json", settings, "darwin").id).toBe("vscode");
  });

  it("selects channel by highest location precision and falls back gracefully", () => {
    const parsed = parseConfig({
      version: 1,
      associations: {
        ".ts": "dual",
        ".rs": "cursor",
        ".py": "sublime",
      },
      editors: {
        dual: {
          preferUri: true,
          uri: {
            file: "dual://file{uriPath}",
            line: "dual://file{uriPath}:{line}",
          },
          command: {
            executable: "/opt/dual/bin/dual",
            args: {
              file: ["--", "{file}"],
              line: ["--line", "{line}", "--", "{file}"],
              range: ["--range", "{line}-{endLine}", "--", "{file}"],
            },
          },
        },
      },
    }, "darwin");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const settings = compileSettings(parsed.value, "/cfg.json", 3, true);

    // For range, `command` supports range (precision 3) > `uri` line (precision 1) -> picks exec!
    const rangeRef: Reference = {
      origin: "plain",
      raw: "src/a.ts:42-56",
      path: "src/a.ts",
      place: { kind: "range", line: 42, endLine: 56 },
    };
    const rangePlan = createOpenPlan(rangeRef, makeFile("/repo/src/a.ts"), settings, "darwin");
    expect(rangePlan.ok).toBe(true);
    if (!rangePlan.ok) return;
    expect(rangePlan.value.action).toEqual({
      kind: "exec",
      exe: "/opt/dual/bin/dual",
      argv: ["--range", "42-56", "--", "/repo/src/a.ts"],
    });
    expect(rangePlan.value.regularUrl).toBe("dual://file/repo/src/a.ts:42");

    // For line, `uri` and `command` tie at precision 1 -> `preferUri: true` chooses URI!
    const lineRef: Reference = {
      origin: "plain",
      raw: "src/a.ts:42",
      path: "src/a.ts",
      place: { kind: "line", line: 42 },
    };
    const linePlan = createOpenPlan(lineRef, makeFile("/repo/src/a.ts"), settings, "darwin");
    expect(linePlan.ok).toBe(true);
    if (!linePlan.ok) return;
    expect(linePlan.value.action).toEqual({
      kind: "uri",
      url: "dual://file/repo/src/a.ts:42",
    });

    // Built-in Cursor preset degrades range `:42-56` to `:42` and preserves `:42:8`
    const cursorRange = createOpenPlan(
      { origin: "plain", raw: "src/lib.rs:42-56", path: "src/lib.rs", place: { kind: "range", line: 42, endLine: 56 } },
      makeFile("/repo/src/my file {line}.rs"),
      settings,
      "darwin",
    );
    expect(cursorRange.ok).toBe(true);
    if (!cursorRange.ok) return;
    expect(cursorRange.value.action).toEqual({
      kind: "uri",
      url: "cursor://file/repo/src/my%20file%20%7Bline%7D.rs:42",
    });

    // CLI-only preset (`sublime`) keeps `regularUrl: undefined` (never silently falls back to OS default)
    // and allows opening `editorOnly` scripts!
    const sublPlan = createOpenPlan(
      { origin: "plain", raw: "build.py:12:4", path: "build.py", place: { kind: "point", line: 12, column: 4 } },
      makeFile("/repo/build.py", "editorOnly"),
      settings,
      "darwin",
    );
    expect(sublPlan.ok).toBe(true);
    if (!sublPlan.ok) return;
    expect(sublPlan.value.regularUrl).toBeUndefined();
    expect(sublPlan.value.action).toEqual({
      kind: "exec",
      exe: "subl",
      argv: ["/repo/build.py:12:4"],
    });
  });

  it("blocks editorOnly files when matched to system default and reports invalid config files", async () => {
    const empty = compileSettings({ version: 1 }, "/cfg.json", 1, false);
    const blocked = createOpenPlan(
      { origin: "plain", raw: "build.sh", path: "build.sh" },
      makeFile("/repo/build.sh", "editorOnly"),
      empty,
      "darwin",
    );
    expect(blocked).toMatchObject({ ok: false, reason: "editorRequired" });

    const brokenPath = join(dir, "broken.json");
    writeFileSync(brokenPath, "{ not json", "utf8");
    const loaded = await loadConfig(brokenPath, "darwin", 1);
    expect(loaded).toMatchObject({ ok: false, reason: "config" });
  });

  it("percent-encodes query-embedded file URLs for textmate and macvim when paths contain &", () => {
    const parsed = parseConfig({
      version: 1,
      associations: {
        ".md": "textmate",
        ".txt": "macvim",
      },
    }, "darwin");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const settings = compileSettings(parsed.value, "/cfg.json", 1, true);

    const tmPlan = createOpenPlan(
      { origin: "plain", raw: "notes.md:12:3", path: "notes.md", place: { kind: "point", line: 12, column: 3 } },
      makeFile("/Users/me/R&D/notes.md"),
      settings,
      "darwin",
    );
    expect(tmPlan.ok).toBe(true);
    if (!tmPlan.ok) return;
    expect(tmPlan.value.action.kind).toBe("uri");
    if (tmPlan.value.action.kind === "uri") {
      const parsedUrl = new URL(tmPlan.value.action.url);
      expect(parsedUrl.searchParams.get("url")).toBe("file:///Users/me/R&D/notes.md");
      expect(parsedUrl.searchParams.get("line")).toBe("12");
      expect(parsedUrl.searchParams.get("column")).toBe("3");
    }

    const mvPlan = createOpenPlan(
      { origin: "plain", raw: "notes.txt:7", path: "notes.txt", place: { kind: "line", line: 7 } },
      makeFile("/Users/me/R&D/notes.txt"),
      settings,
      "darwin",
    );
    expect(mvPlan.ok).toBe(true);
    if (!mvPlan.ok) return;
    expect(mvPlan.value.action.kind).toBe("uri");
    if (mvPlan.value.action.kind === "uri") {
      const parsedUrl = new URL(mvPlan.value.action.url);
      expect(parsedUrl.searchParams.get("url")).toBe("file:///Users/me/R&D/notes.txt");
      expect(parsedUrl.searchParams.get("line")).toBe("7");
    }
  });

  it("rejects placeholders in executable even immediately after an arg placeholder error", () => {
    const failedArgs = parseConfig({
      version: 1,
      editors: {
        first: {
          command: {
            executable: "/usr/local/bin/editor",
            args: { file: ["--{unsupportedPlaceholder}", "{file}"] },
          },
        },
      },
    }, "linux");
    expect(failedArgs.ok).toBe(false);

    const placeholderExe = parseConfig({
      version: 1,
      editors: {
        second: {
          command: {
            executable: "/{file}/editor",
            args: { file: ["{file}"] },
          },
        },
      },
    }, "linux");
    expect(placeholderExe.ok).toBe(false);
    if (!placeholderExe.ok) {
      expect(placeholderExe.detail).toContain("cannot contain placeholders");
    }
  });

  it("respects explicit platform overrides without leaking host path semantics", () => {
    expect(extractSuffixes("C:\\Users\\me\\types.d.ts", "win32")).toEqual([".d.ts", ".ts"]);
    expect(extractSuffixes("/Users/me/types.d.ts", "darwin")).toEqual([".d.ts", ".ts"]);
  });
});
