#!/usr/bin/env node
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { createTestEnvironment } from "../../../../test-support/environment.mjs";
import { inspectPiHost } from "../../../../scripts/pi-host.mjs";
import { runTestProcess } from "../../../../scripts/test-process.mjs";

const script = fileURLToPath(import.meta.url);
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const profiles = JSON.parse(readFileSync(join(repo, "config/plugins.json"), "utf8"))
  .filter(({ theme }) => theme);
const host = inspectPiHost();
const textOf = lines => lines.map(stripVTControlCharacters).join("\n");
const resultOf = (body, details) => ({ content: [{ type: "text", text: body }], details, isError: false });

async function verify(profile, evidence) {
  const {
    AssistantMessageComponent, createAgentSession, DefaultResourceLoader, getMarkdownTheme,
    generateDiffString, SessionManager, SettingsManager, ToolExecutionComponent,
  } = await import("@earendil-works/pi-coding-agent");
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const { visibleWidth } = await import("@earendil-works/pi-tui");
  const hostDist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
  const { initTheme, loadThemeFromPath, setThemeInstance, setThemeJsonValidator } = await import(
    pathToFileURL(join(hostDist, "modes/interactive/theme/theme.js")).href
  );
  const { validateThemeJson } = await import(
    pathToFileURL(join(hostDist, "modes/interactive/theme/theme-schema.js")).href
  );
  setThemeJsonValidator(validateThemeJson);
  initTheme("dark", false);
  const cwd = mkdtempSync(join(process.env.TMPDIR, "workspace-"));
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  const extensionDir = join(repo, "extensions", profile.name);
  const themePath = join(extensionDir, "themes", `${profile.theme}.json`);
  const base = loadThemeFromPath(themePath, "truecolor");
  const changed = token => {
    const document = JSON.parse(readFileSync(themePath, "utf8"));
    document.colors[token] = "#2af0d3";
    const filename = join(cwd, `${token}.json`);
    writeFileSync(filename, JSON.stringify(document));
    return loadThemeFromPath(filename, "truecolor");
  };
  const extensionPath = join(extensionDir, "dist/index.js");
  const referenceDir = join(cwd, "reference");
  const referencePath = join(referenceDir, "reference-theme.mjs");
  // Relative imports, including lazy chunks, must use a separate module cache in the reference.
  cpSync(dirname(extensionPath), referenceDir, { recursive: true });
  renameSync(join(referenceDir, "index.js"), referencePath);
  async function load(path) {
    const settingsManager = SettingsManager.inMemory({ defaultProjectTrust: "never" });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noSkills: true, noContextFiles: true, noPromptTemplates: true,
      additionalExtensionPaths: [path],
    });
    await resourceLoader.reload();
    const { session, extensionsResult } = await createAgentSession({
      cwd, agentDir, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(cwd),
    });
    if (extensionsResult.errors.length) {
      session.dispose();
      throw new Error(JSON.stringify(extensionsResult.errors));
    }
    return session;
  }
  const checks = [];
  const errors = [];
  const frames = {};
  const { files } = JSON.parse(readFileSync(join(extensionDir, "package.json"), "utf8"));
  const report = {
    profile: profile.name, host, pid: process.pid,
    bundleSha256: createHash("sha256").update(readFileSync(extensionPath)).digest("hex"),
    filesSha256: Object.fromEntries(files.map(file => [
      file, createHash("sha256").update(readFileSync(join(extensionDir, file))).digest("hex"),
    ])),
    checks, errors, frames,
  };
  let session, reference;
  try {
    session = await load(extensionPath);
    reference = await load(referencePath);
    const markdown = session.extensionRunner.getMarkdownTransformers();
    const referenceMarkdown = reference.extensionRunner.getMarkdownTransformers();
    if (!markdown.length || !referenceMarkdown.length) throw new Error("The built theme registered no Markdown transformer");
    for (const source of [session, reference]) source.extensionRunner.onError(error => errors.push(error));
    setThemeInstance(base);
    const redraw = { requestRender() {} };
    let nextId = 0;

    function tool(source, name, args, expanded) {
      const renderer = source.extensionRunner.resolveToolRenderers(name, () => source.getToolDefinition(name));
      if (!renderer) throw new Error(`The host did not resolve a renderer for ${name}`);
      const view = new ToolExecutionComponent(name, `proof-${++nextId}`, args, { showImages: false }, renderer, redraw, cwd);
      view.setArgsComplete();
      view.markExecutionStarted();
      view.setExpanded(expanded);
      return view;
    }

    function check(label, passed, difference) {
      checks.push({ label, passed, ...(difference && { difference }) });
      if (!passed) console.error(`${profile.name}: FAIL ${label}`);
    }

    function compare(label, mounted, fresh, width) {
      const actual = [...mounted.render(width)];
      const expected = [...fresh.render(width)];
      frames[`${label} @ ${width}`] = actual;
      const bad = Array.from({ length: Math.max(actual.length, expected.length) })
        .findIndex((_, index) => actual[index] !== expected[index]);
      check(`${label} @ ${width}: mounted equals fresh`, bad < 0, bad < 0 ? undefined : {
        line: bad + 1, mountedRows: actual.length, freshRows: expected.length,
        mounted: actual[bad], fresh: expected[bad],
      });
      const tooWide = actual.find(line => visibleWidth(line) > width);
      check(`${label} @ ${width}: fits viewport`, tooWide === undefined, tooWide && {
        columns: visibleWidth(tooWide), text: stripVTControlCharacters(tooWide),
      });
      return actual;
    }

    function toolHistory(label, name, args, states, colorToken) {
      const mounted = tool(session, name, args, true);
      const frame = (step, width, expanded, outputPad = 1) => {
        const fresh = tool(reference, name, args, expanded);
        if (outputPad !== 1) fresh.setOutputPad(outputPad);
        fresh.updateResult(step.result, step.partial);
        return compare(`${label} / ${step.label}`, mounted, fresh, width);
      };
      for (const step of states) {
        mounted.updateResult(step.result, step.partial);
        const lines = frame(step, 81, true);
        const text = textOf(lines);
        check(`${label} / ${step.label}: current marker is visible`, text.includes(step.marker));
        check(`${label} / ${step.label}: stale marker is absent`, !step.absent || !text.includes(step.absent));
        if (step.secrets) {
          check(`${label} / ${step.label}: synthetic secrets are redacted`, step.secrets.every(secret => !lines.some(line => line.includes(secret))));
        }
      }
      const final = states.at(-1);
      mounted.setExpanded(false);
      frame({ ...final, label: "collapsed" }, 81, false);
      mounted.setExpanded(true);
      frame({ ...final, label: "expanded again / narrow" }, 37, true);
      mounted.setOutputPad(0);
      frame({ ...final, label: "padding removed" }, 37, true, 0);
      mounted.setOutputPad(1);
      const original = frame({ ...final, label: "wide after resize" }, 137, true);
      setThemeInstance(changed(colorToken));
      mounted.invalidate();
      const recolored = frame({ ...final, label: `only ${colorToken} changed` }, 137, true);
      check(`${label}: recoloring exercised visible styles`, JSON.stringify(recolored) !== JSON.stringify(original)
        && textOf(recolored) === textOf(original)
        && recolored.some(line => line.includes("38;2;42;240;211") || line.includes("48;2;42;240;211")));
      setThemeInstance(base);
      mounted.invalidate();
      frame({ ...final, label: "original palette restored" }, 81, true);
    }

    const step = (label, body, marker, absent, partial = true, details) => ({
      label, result: resultOf(body, details), marker, absent, partial,
    });
    const colored = "\x1b[1;36mSTREAM-FIRST\x1b[0m";
    const long = `WRAP-START-${"界e\u0301 ".repeat(99)}-WRAP-END`;
    const rolling = Array.from({ length: 165 }, (_, i) => `TAIL-${String(i).padStart(3, "0")} ${"tail ".repeat(8)}`);
    const bash = [
      step("initial", `${colored}\nREPLACED-MARKER\n`, "STREAM-FIRST"),
      step("append across a line break", `${colored}\nREPLACED-MARKER\nAPPEND-MARKER\n`, "APPEND-MARKER"),
      step("unfinished wide row", `${colored}\nREPLACED-MARKER\nAPPEND-MARKER\n${long.slice(0, 100)}`, "WRAP-START"),
      step("long row wraps", `${colored}\nREPLACED-MARKER\nAPPEND-MARKER\n${long}\n`, "WRAP-END"),
      step("replace earlier line without changing its length", `${colored}\nALTEREDX-MARKER\nAPPEND-MARKER\n${long}\n`, "ALTEREDX-MARKER", "REPLACED-MARKER"),
      step("sliding tail", rolling.slice(0, 150).join("\n"), "TAIL-149", "STREAM-FIRST"),
      step("sliding tail drops a prefix and appends", rolling.slice(15).join("\n"), "TAIL-164", "TAIL-000"),
      step("interior replacement in a long stream", rolling.slice(15).join("\n").replace("TAIL-089", "CHANGED!"),
        "CHANGED!", "TAIL-089"),
      step("partial ANSI escape", `${colored}\n\x1b[38;2;18;44`, "STREAM-FIRST", "CHANGED!"),
      step("complete ANSI escape and unfinished line", `${colored}\n\x1b[38;2;18;44;60mPROGRESS-ONE`, "PROGRESS-ONE"),
      step("replace terminal progress", `${colored}\n\x1b[38;2;18;44;60mPROGRESS-TWO\x1b[0m\n`, "PROGRESS-TWO", "PROGRESS-ONE"),
      step("settled, changed output and trailing whitespace", `${long}\nFINAL-SHELL-ROW\n\n`, "FINAL-SHELL-ROW", "TAIL-164", false),
    ];
    const apiKey = "synthetic-fixture-value-first";
    const otherKey = "synthetic-fixture-value-later";
    const mcpUriSecret = "synthetic-uri-query-value";
    const payload = (state, value) => JSON.stringify({
      phase: state, apiKey: value, uri: `proof://sample/resource?client_secret=${mcpUriSecret}&v=1`,
    }, null, 2);
    const mcp = [
      { ...step("running output", payload("REMOTE-FIRST", apiKey), "REMOTE-FIRST"), secrets: [apiKey, mcpUriSecret] },
      { ...step("running output replaced", payload("REMOTE-LATER", otherKey), "REMOTE-LATER", "REMOTE-FIRST"), secrets: [apiKey, otherKey, mcpUriSecret] },
      { ...step("settled", payload("REMOTE-FINAL", otherKey), "REMOTE-FINAL", "REMOTE-LATER", false), secrets: [apiKey, otherKey, mcpUriSecret] },
    ];
    const oldText = Array.from({ length: 360 }, (_, i) =>
      `${i % 9 === 1 ? "same" : "old"}-${i} ${i === 0 ? long : ""}`).join("\n") + "\n";
    const newText = oldText.replace(/^old-/gm, "new-");
    const diff = generateDiffString(oldText, newText);
    const read = [
      step("initial", "export const message = 'READ-FIRST';\n", "READ-FIRST", undefined, false),
      step("new file contents replace old", "export const message = 'READ-FINAL';\n", "READ-FINAL", "READ-FIRST", false),
    ];
    const casesToRun = [
      ["Bash", () => toolHistory("Bash", "bash", { command: "printf '%s\\n' verification" }, bash,
        profile.name === "codex-ui" ? "dim" : "toolOutput")],
      ["MCP", () => toolHistory("MCP", "mcp__proof__report", { apiKey }, mcp, "syntaxString")],
      ["Read", () => toolHistory("Read", "read", { path: "verification.ts" }, read,
        profile.name === "claude-code-ui" ? "syntaxString" : "toolOutput")],
      ["Edit", () => toolHistory("Edit", "edit", {
        path: "verification.txt", edits: [{ oldText, newText }],
      }, [{
        label: "large diff", result: resultOf("Successfully replaced text", diff),
        marker: "new-359", partial: false,
      }], "toolSuccessBg")],
      ["Markdown", () => {
        const mounted = new AssistantMessageComponent(undefined, false, getMarkdownTheme(), undefined, 1, markdown);
        const bodies = [
          "REPLACED-HEADING\n\n> - quoted item",
          "REWRITTEN-HEADING\n\n> - quoted item\n\n```ts\nconst marker = 'CODE-ROW';",
          "FINAL-HEADING\n\n> - quoted item\n\n```ts\nconst marker = 'CODE-ROW';\n```\n\n**FINAL-MARKDOWN**",
        ];
        const messages = bodies.map(body => fauxAssistantMessage([
          { type: "thinking", thinking: "THINKING-ROW" }, { type: "text", text: body },
        ]));
        const markers = ["REPLACED-HEADING", "CODE-ROW", "FINAL-MARKDOWN"];
        function freshMessage(message, streaming, hideThinking = false) {
          const fresh = new AssistantMessageComponent(undefined, hideThinking, getMarkdownTheme(), undefined, 1, referenceMarkdown);
          fresh.updateContent(message, streaming);
          return fresh;
        }
        for (const [index, message] of messages.entries()) {
          const streaming = index < messages.length - 1;
          mounted.updateContent(message, streaming);
          for (const width of [81, 37, 137]) {
            const actual = textOf(compare(`Markdown / update ${index + 1}`, mounted, freshMessage(message, streaming), width));
            check(`Markdown / update ${index + 1} @ ${width}: current marker is visible`, actual.includes(markers[index]));
          }
        }
        const settled = messages.at(-1);
        for (const hide of [true, false]) {
          mounted.setHideThinkingBlock(hide);
          const label = `Markdown / thinking ${hide ? "collapsed" : "restored"}`;
          const lines = compare(label, mounted, freshMessage(settled, false, hide), 81);
          check(`${label}: applies current visibility`, textOf(lines).includes("THINKING-ROW") === !hide);
        }
      }],
    ];

    for (const [label, run] of casesToRun) {
      try { run(); }
      catch (error) { errors.push({ label, error: error.stack }); }
      finally { setThemeInstance(base); }
    }
  } catch (error) {
    errors.push({ label: "launch", error: error.stack });
  } finally {
    reference?.dispose();
    session?.dispose();
    writeFileSync(evidence, JSON.stringify(report, null, 2) + "\n");
  }
  if (errors.length) console.error(JSON.stringify(errors, null, 2));
  const failed = checks.filter(check => !check.passed).length;
  console.log(JSON.stringify({ profile: profile.name, checks: checks.length, failed, errors: errors.length, evidence }));
  return failed || errors.length ? 1 : 0;
}

const [selection, workerEvidence, ...extra] = process.argv.slice(2);
const selected = profiles.filter(({ name }) => selection === "all" || name === selection);
if (extra.length || selected.length === 0) {
  throw new Error(`Usage: pnpm exec node ${script} all|${profiles.map(({ name }) => name).join("|")}`);
}
if (workerEvidence) {
  if (process.env.PI_TEST_ISOLATED !== "1" || selected.length !== 1) throw new Error("Expected an isolated worker");
  process.exitCode = await verify(selected[0], workerEvidence);
} else {
  const evidenceRoot = join(repo, ".tmp/test-results");
  mkdirSync(evidenceRoot, { recursive: true });
  const evidence = mkdtempSync(join(evidenceRoot, "render-equivalence-"));
  process.exitCode = 0;
  for (const profile of selected) {
    const isolation = createTestEnvironment("render-equivalence", repo);
    const status = await runTestProcess(process.execPath, [script, profile.name, join(evidence, `${profile.name}.json`)], isolation);
    if (status !== 0) process.exitCode = status;
    if (status === 130 || status === 143) break;
  }
}
