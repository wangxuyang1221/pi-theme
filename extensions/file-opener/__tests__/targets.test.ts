import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Scope } from "../src/model.js";
import {
  classifyFile,
  createTargetChecks,
  defaultPathExt,
  inspectTarget,
  resolveLocal,
} from "../src/targets.js";

describe("file-opener targets and safety", () => {
  let root: string;
  let cwd: string;
  let home: string;
  let scope: Scope;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-file-opener-targets-"));
    cwd = join(root, "repo");
    home = join(root, "home");
    mkdirSync(join(cwd, "src"), { recursive: true });
    mkdirSync(home, { recursive: true });
    scope = { cwd, home, platform: process.platform, pathExt: defaultPathExt(process.platform) };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("resolves relative paths strictly against cwd, home, and rejects unsafe Windows forms", () => {
    const posixScope: Scope = { cwd: "/work/app", home: "/home/dev", platform: "darwin", pathExt: [] };
    expect(resolveLocal({ origin: "plain", raw: "src/a.ts", path: "src/a.ts" }, posixScope)).toEqual({
      ok: true,
      value: "/work/app/src/a.ts",
    });
    expect(resolveLocal({ origin: "plain", raw: "../shared.ts", path: "../shared.ts" }, posixScope)).toEqual({
      ok: true,
      value: "/work/shared.ts",
    });
    expect(resolveLocal({ origin: "plain", raw: "~/notes.md", path: "~/notes.md" }, posixScope)).toEqual({
      ok: true,
      value: "/home/dev/notes.md",
    });
    expect(resolveLocal({ origin: "plain", raw: "C:\\a.ts", path: "C:\\a.ts" }, posixScope).ok).toBe(false);

    const winScope: Scope = {
      cwd: "C:\\work\\app",
      home: "C:\\Users\\dev",
      platform: "win32",
      pathExt: [".com", ".exe", ".bat", ".cmd"],
    };
    expect(resolveLocal({ origin: "plain", raw: "src\\a.ts", path: "src\\a.ts" }, winScope)).toEqual({
      ok: true,
      value: "C:\\work\\app\\src\\a.ts",
    });
    expect(resolveLocal({ origin: "plain", raw: "\\\\server\\share\\a.ts", path: "\\\\server\\share\\a.ts" }, winScope).ok).toBe(false);
    expect(resolveLocal({ origin: "plain", raw: "C:relative.ts", path: "C:relative.ts" }, winScope).ok).toBe(false);
    expect(resolveLocal({ origin: "plain", raw: "C:\\work\\CON.txt", path: "C:\\work\\CON.txt" }, winScope).ok).toBe(false);
    expect(resolveLocal({ origin: "plain", raw: "C:\\work\\a.ts:stream", path: "C:\\work\\a.ts:stream" }, winScope).ok).toBe(false);
  });

  it("classifies viewable files, editor-only scripts, and hard-rejected binaries/launchers", async () => {
    const tsFile = join(cwd, "src", "main.ts");
    const rtfFile = join(cwd, "notes.rtf");
    const pdfFile = join(cwd, "spec.pdf");
    const pngFile = join(cwd, "logo.png");
    const fakePng = join(cwd, "fake.png");
    const shNonExec = join(cwd, "build.sh");
    const shExec = join(cwd, "direct.sh");
    const pyFile = join(cwd, "script.py");
    const execText = join(cwd, "run-tool");
    const cmdFile = join(cwd, "evil.command");
    const desktopDisguised = join(cwd, "trick.txt");
    const mzPlainText = join(cwd, "mz-note.txt");
    const appDir = join(cwd, "Demo.app");
    const appInner = join(appDir, "Contents", "Info.plist");
    const symlinkToCmd = join(cwd, "readme-link.md");
    const brokenLink = join(cwd, "broken.md");

    writeFileSync(tsFile, "export const x = 1;\n", "utf8");
    writeFileSync(rtfFile, "{\\rtf1\\ansi Hello RTF}\n", "utf8");
    writeFileSync(pdfFile, Buffer.from("%PDF-1.7\n1 0 obj\n", "ascii"));
    writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
    // ELF binary disguised as .png
    writeFileSync(fakePng, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
    writeFileSync(shNonExec, "#!/usr/bin/env bash\necho hi\n", "utf8");
    chmodSync(shNonExec, 0o644);
    writeFileSync(shExec, "#!/usr/bin/env bash\necho direct\n", "utf8");
    chmodSync(shExec, 0o755);
    writeFileSync(pyFile, "print('hi')\n", "utf8");
    writeFileSync(execText, "#!/usr/bin/env node\nconsole.log(1)\n", "utf8");
    chmodSync(execText, 0o755);
    writeFileSync(cmdFile, "#!/bin/sh\necho bad\n", "utf8");
    chmodSync(cmdFile, 0o755);
    writeFileSync(desktopDisguised, "[Desktop Entry]\nType=Application\nExec=sh\n", "utf8");
    writeFileSync(mzPlainText, "MZ note about file formats\n", "utf8");
    mkdirSync(join(appDir, "Contents"), { recursive: true });
    writeFileSync(appInner, "<plist/>\n", "utf8");
    symlinkSync(cmdFile, symlinkToCmd);
    symlinkSync(join(cwd, "does-not-exist.md"), brokenLink);

    const rTs = await inspectTarget(tsFile, scope);
    expect(rTs.ok && rTs.value.access).toBe("view");

    const rRtf = await inspectTarget(rtfFile, scope);
    expect(rRtf.ok && rRtf.value.access).toBe("view");

    const rPdf = await inspectTarget(pdfFile, scope);
    expect(rPdf.ok && rPdf.value.access).toBe("view");

    const rPng = await inspectTarget(pngFile, scope);
    expect(rPng.ok && rPng.value.access).toBe("view");

    const rMz = await inspectTarget(mzPlainText, scope);
    expect(rMz.ok && rMz.value.access).toBe("view");

    // Non-executable source scripts require an explicit editor (never system default).
    const rSh = await inspectTarget(shNonExec, scope);
    expect(rSh.ok && rSh.value.access).toBe("editorOnly");
    const rPy = await inspectTarget(pyFile, scope);
    expect(rPy.ok && rPy.value.access).toBe("editorOnly");

    // Directly executable files (+x) are hard-rejected everywhere.
    expect((await inspectTarget(shExec, scope))).toMatchObject({ ok: false, reason: "unsafe" });
    expect((await inspectTarget(execText, scope))).toMatchObject({ ok: false, reason: "unsafe" });

    // Hard rejections
    expect((await inspectTarget(join(cwd, "src"), scope))).toMatchObject({ ok: false, reason: "notFile" });
    expect((await inspectTarget(join(cwd, "missing.ts"), scope))).toMatchObject({ ok: false, reason: "missing" });
    expect((await inspectTarget(brokenLink, scope))).toMatchObject({ ok: false, reason: "missing" });
    expect((await inspectTarget(fakePng, scope))).toMatchObject({ ok: false, reason: "unsafe" });
    expect((await inspectTarget(cmdFile, scope))).toMatchObject({ ok: false, reason: "unsafe" });
    expect((await inspectTarget(symlinkToCmd, scope))).toMatchObject({ ok: false, reason: "unsafe" });
    expect((await inspectTarget(desktopDisguised, scope))).toMatchObject({ ok: false, reason: "unsafe" });
    expect((await inspectTarget(appInner, scope))).toMatchObject({ ok: false, reason: "unsafe" });
  });

  it("enforces Windows script safety and PE/Mach-O/Wasm/LNK magic rejection", () => {
    const winScope: Scope = {
      cwd: "C:\\repo",
      home: "C:\\Users\\dev",
      platform: "win32",
      pathExt: [".com", ".exe", ".bat", ".cmd", ".js"],
    };
    expect(classifyFile(["C:\\repo\\app.js"], 0o644, Buffer.from("console.log(1)\n"), winScope)).toEqual({
      ok: true,
      value: "editorOnly",
    });

    // PE header ("MZ" + e_lfanew=64 -> "PE\0\0")
    const pe = Buffer.alloc(128, 0);
    pe[0] = 0x4d;
    pe[1] = 0x5a;
    pe[60] = 64;
    pe[64] = 0x50;
    pe[65] = 0x45;
    expect(classifyFile(["C:\\repo\\notes.ts"], 0o644, pe, winScope)).toMatchObject({ ok: false, reason: "unsafe" });

    // Mach-O 64-bit
    const macho = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01]);
    expect(classifyFile(["/repo/notes.ts"], 0o644, macho, scope)).toMatchObject({ ok: false, reason: "unsafe" });

    // Wasm
    const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    expect(classifyFile(["/repo/notes.ts"], 0o644, wasm, scope)).toMatchObject({ ok: false, reason: "unsafe" });

    // Windows LNK
    const lnk = Buffer.from([0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00]);
    expect(classifyFile(["/repo/notes.txt"], 0o644, lnk, scope)).toMatchObject({ ok: false, reason: "unsafe" });
  });

  it("coalesces concurrent probes, caches with TTL, and supports targeted invalidation", async () => {
    let clock = 1000;
    let probeCalls = 0;
    const checks = createTargetChecks(
      async (abs) => {
        probeCalls++;
        if (abs.endsWith("missing.ts")) {
          return { ok: false, reason: "missing" };
        }
        return {
          ok: true,
          value: {
            absolute: abs,
            real: abs,
            id: { dev: 1n, ino: 2n, mtimeNs: 3n, size: 4n },
            access: "view",
          },
        };
      },
      scope,
      () => clock,
    );

    // Concurrent calls for the same path coalesce into 1 probe.
    const [a, b] = await Promise.all([
      checks.lookup("/repo/a.ts"),
      checks.lookup("/repo/a.ts"),
    ]);
    expect(a.ok && b.ok).toBe(true);
    expect(probeCalls).toBe(1);

    // Within 5s positive TTL: cache hit.
    clock += 3000;
    await checks.lookup("/repo/a.ts");
    expect(probeCalls).toBe(1);

    // Past 5s positive TTL: re-probe.
    clock += 3000;
    await checks.lookup("/repo/a.ts");
    expect(probeCalls).toBe(2);

    // Negative cache invalidated by `invalidateNegative()`.
    await checks.lookup("/repo/missing.ts");
    expect(probeCalls).toBe(3);
    await checks.lookup("/repo/missing.ts");
    expect(probeCalls).toBe(3);
    checks.invalidateNegative();
    await checks.lookup("/repo/missing.ts");
    expect(probeCalls).toBe(4);
  });

  it("ignores stale pre-clear in-flight probes so they cannot overwrite newer cache entries or drop newer inflight tasks", async () => {
    const resolvers: Array<(res: { ok: true; value: { absolute: string; real: string; id: { dev: bigint; ino: bigint; mtimeNs: bigint; size: bigint }; access: "view" } }) => void> = [];
    const checks = createTargetChecks(
      async () => new Promise((resolve) => { resolvers.push(resolve); }),
      { cwd: "/repo", home: "/home/me", platform: "darwin", pathExt: [] },
      () => 1_000,
    );

    const oldLookup = checks.lookup("/repo/race.ts");
    expect(resolvers.length).toBe(1);
    checks.clear();

    const newLookup = checks.lookup("/repo/race.ts");
    expect(resolvers.length).toBe(2);

    // Newer probe finishes first with ino=2n; stale pre-clear probe finishes late with ino=1n.
    resolvers[1]!({ ok: true, value: { absolute: "/repo/race.ts", real: "/repo/race.ts", id: { dev: 1n, ino: 2n, mtimeNs: 2n, size: 2n }, access: "view" } });
    await newLookup;
    resolvers[0]!({ ok: true, value: { absolute: "/repo/race.ts", real: "/repo/race.ts", id: { dev: 1n, ino: 1n, mtimeNs: 1n, size: 1n }, access: "view" } });
    await oldLookup;

    const cached = await checks.lookup("/repo/race.ts");
    expect(cached.ok).toBe(true);
    if (cached.ok) expect(cached.value.id.ino).toBe(2n);
  });

  it("drops in-flight probes on invalidatePaths so stale missing results cannot re-enter cache", async () => {
    type ProbeResult = { ok: true; value: { absolute: string; real: string; id: { dev: bigint; ino: bigint; mtimeNs: bigint; size: bigint }; access: "view" } }
      | { ok: false; reason: "missing" };
    const resolvers: Array<(res: ProbeResult) => void> = [];
    const checks = createTargetChecks(
      async () => new Promise<ProbeResult>((resolve) => { resolvers.push(resolve); }),
      { cwd: "/repo", home: "/home/me", platform: "darwin", pathExt: [] },
      () => 1_000,
    );

    const staleMissing = checks.lookup("/repo/created.ts");
    expect(resolvers.length).toBe(1);
    checks.invalidatePaths(["/repo/created.ts"]);

    const freshCreated = checks.lookup("/repo/created.ts");
    expect(resolvers.length).toBe(2);
    expect(freshCreated).not.toBe(staleMissing);

    // Late stale missing resolves after fresh exists result; cache keeps the created file.
    resolvers[1]!({ ok: true, value: { absolute: "/repo/created.ts", real: "/repo/created.ts", id: { dev: 1n, ino: 9n, mtimeNs: 9n, size: 9n }, access: "view" } });
    await freshCreated;
    resolvers[0]!({ ok: false, reason: "missing" });
    await staleMissing;

    const cached = await checks.lookup("/repo/created.ts");
    expect(cached.ok).toBe(true);
    if (cached.ok) expect(cached.value.id.ino).toBe(9n);
  });
});
