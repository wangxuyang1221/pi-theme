import { describe, expect, it } from "vitest";
import { lexBody } from "../src/pi-markdown.js";
import { collectReferences, parseReference, scanLeaf, splitPlaceSuffix } from "../src/references.js";

describe("file-opener references", () => {
  it("parses valid line, point, and range suffixes and rejects malformed ones", () => {
    expect(splitPlaceSuffix("src/main.ts:42", "darwin")).toEqual({
      path: "src/main.ts",
      place: { kind: "line", line: 42 },
    });
    expect(splitPlaceSuffix("src/main.ts:42:8", "darwin")).toEqual({
      path: "src/main.ts",
      place: { kind: "point", line: 42, column: 8 },
    });
    expect(splitPlaceSuffix("src/main.ts:42-56", "darwin")).toEqual({
      path: "src/main.ts",
      place: { kind: "range", line: 42, endLine: 56 },
    });
    expect(splitPlaceSuffix("src/main.ts#L42", "darwin")).toEqual({
      path: "src/main.ts",
      place: { kind: "line", line: 42 },
    });
    expect(splitPlaceSuffix("src/main.ts#L42C8", "darwin")).toEqual({
      path: "src/main.ts",
      place: { kind: "point", line: 42, column: 8 },
    });
    expect(splitPlaceSuffix("src/main.ts#L42-L56", "darwin")).toEqual({
      path: "src/main.ts",
      place: { kind: "range", line: 42, endLine: 56 },
    });
    expect(splitPlaceSuffix("src/main.ts#L42-56", "darwin")).toEqual({
      path: "src/main.ts",
      place: { kind: "range", line: 42, endLine: 56 },
    });

    // Malformed suffixes fail the entire candidate instead of truncating.
    for (const bad of [
      "src/main.ts:0",
      "src/main.ts:01",
      "src/main.ts:42:0",
      "src/main.ts:56-42",
      "src/main.ts:",
      "src/main.ts#L",
      "src/main.ts#L0",
      "src/main.ts:42#L10",
      "src/main.ts#L42:8",
      "src/main.ts:9999999999",
    ]) {
      expect(splitPlaceSuffix(bad, "darwin"), bad).toBeUndefined();
    }
  });

  it("recognizes absolute, relative, home, bare, route, CJK, and Windows paths", () => {
    const posixCases = [
      "/Users/me/project/src/main.ts",
      "src/main.ts:42",
      "./src/main.ts:42:8",
      "../config.json",
      "~/Documents/notes.md#L12",
      "README.md",
      "package.json",
      "Makefile",
      ".gitignore",
      "app/(auth)/[id]/page.tsx:10-20",
      "docs/架构设计.md",
    ];
    for (const raw of posixCases) {
      expect(parseReference(raw, "plain", "darwin"), raw).toBeDefined();
    }

    expect(parseReference("C:\\Users\\me\\src\\main.ts:42:8", "plain", "win32")).toEqual({
      origin: "plain",
      raw: "C:\\Users\\me\\src\\main.ts:42:8",
      path: "C:\\Users\\me\\src\\main.ts",
      place: { kind: "point", line: 42, column: 8 },
    });
    expect(parseReference("C:\\Users\\me\\src\\main.ts", "plain", "darwin")).toBeUndefined();

    // Reject pure version strings, URLs, emails, and directory trailing slashes.
    for (const bad of [
      "v1.11.0",
      "1.2.3",
      "https://example.com/src/main.ts",
      "mailto:user@example.com",
      "user@example.com",
      "src/",
      "..",
      ".",
      "~user/file.ts",
      "//host/share/file.ts",
    ]) {
      expect(parseReference(bad, "plain", "darwin"), bad).toBeUndefined();
    }
  });

  it("handles CJK prose, punctuation, balanced route delimiters, and URL skipping in plain text", () => {
    const line = "请看src/main.ts:42这个文件，见（app/(auth)/[id]/page.tsx），再看 docs/架构设计.md、~/Personal.md、../outside.md 和 README.md。忽略 https://example.com/src/main.ts 与 v1.11.0。";
    const hits = scanLeaf(line, "plain", "darwin").map((h) => h.ref.raw);
    expect(hits).toEqual([
      "src/main.ts:42",
      "app/(auth)/[id]/page.tsx",
      "docs/架构设计.md",
      "~/Personal.md",
      "../outside.md",
      "README.md",
    ]);
  });

  it("handles inline code spaces, commas, leading hyphens, and rejects shell operators", () => {
    expect(scanLeaf("docs/My Design.pdf:3", "code", "darwin").map((h) => h.ref)).toEqual([
      { origin: "code", raw: "docs/My Design.pdf:3", path: "docs/My Design.pdf", place: { kind: "line", line: 3 } },
    ]);
    // Regression: filenames containing spaces, commas, leading hyphens, or command-like prefixes must stay intact.
    expect(scanLeaf("docs/notes.md draft.md", "code", "darwin").map((h) => h.ref)).toEqual([
      { origin: "code", raw: "docs/notes.md draft.md", path: "docs/notes.md draft.md" },
    ]);
    expect(scanLeaf("special/notes.md,appendix.md", "code", "darwin").map((h) => h.ref)).toEqual([
      { origin: "code", raw: "special/notes.md,appendix.md", path: "special/notes.md,appendix.md" },
    ]);
    expect(scanLeaf("My Project/note.md", "code", "darwin").map((h) => h.ref)).toEqual([
      { origin: "code", raw: "My Project/note.md", path: "My Project/note.md" },
    ]);
    expect(scanLeaf("go notes.md", "code", "darwin").map((h) => h.ref)).toEqual([
      { origin: "code", raw: "go notes.md", path: "go notes.md" },
    ]);
    expect(scanLeaf("-draft.md", "code", "darwin").map((h) => h.ref)).toEqual([
      { origin: "code", raw: "-draft.md", path: "-draft.md" },
    ]);
    // Never extracts `src/main.ts` from a command string; shell operators and newlines are rejected at parse time.
    expect(scanLeaf("pnpm test src/main.ts", "code", "darwin").map((h) => h.ref.path)).not.toContain("src/main.ts");
    expect(scanLeaf("cat a.ts && rm -rf /", "code", "darwin")).toEqual([]);
    expect(scanLeaf("echo src/main.ts\n", "code", "darwin")).toEqual([]);
  });

  it("validates Markdown link hrefs including file:// URLs and rejects unsafe schemes/fragments", () => {
    expect(parseReference("src/main.ts:42-56", "link", "darwin")).toEqual({
      origin: "link",
      raw: "src/main.ts:42-56",
      path: "src/main.ts",
      place: { kind: "range", line: 42, endLine: 56 },
    });
    expect(parseReference("docs/My%20File.md#L8", "link", "darwin")).toEqual({
      origin: "link",
      raw: "docs/My%20File.md#L8",
      path: "docs/My File.md",
      place: { kind: "line", line: 8 },
    });
    expect(parseReference("file:///tmp/demo.ts#L10C3", "link", "darwin")).toEqual({
      origin: "link",
      raw: "file:///tmp/demo.ts#L10C3",
      path: "/tmp/demo.ts",
      place: { kind: "point", line: 10, column: 3 },
    });
    for (const bad of [
      "https://pi.dev/docs",
      "cursor://file/tmp/a.ts",
      "file://evil.host/tmp/a.ts",
      "file:///tmp/a.ts?x=1",
      "file:///tmp/a.ts#section",
      "src/a%2Fb.ts",
      "src/%E0%A4%A.ts",
      "#heading",
    ]) {
      expect(parseReference(bad, "link", "darwin"), bad).toBeUndefined();
    }
  });

  it("excludes fenced/indented code, HTML, images, LaTeX, and link labels when collecting from Markdown", () => {
    const md = [
      "Intro `src/main.ts:42` and [README.md](docs/guide.md#L5) and ![img](assets/logo.png).",
      "",
      "```ts",
      "const p = 'src/in-fence.ts:10';",
      "```",
      "",
      "    src/in-indent.ts:20",
      "",
      "<div>src/in-html.ts:30</div>",
      "",
      "Inline math $src/in-math.ts$ and real file ./package.json.",
      "",
      "| File | Note |",
      "| --- | --- |",
      "| `src/table.ts:9` | ok |",
    ].join("\n");

    const refs = collectReferences(lexBody(md), "darwin").map((h) => `${h.ref.origin}:${h.ref.raw}`);
    expect(refs).toEqual([
      "code:src/main.ts:42",
      "link:docs/guide.md#L5",
      "plain:./package.json",
      "code:src/table.ts:9",
    ]);
  });

  it("handles soft single-newline paragraphs, parenthesized refs, and CJK-prefixed paths without mis-splitting", () => {
    // S1: soft line breaks inside a single Markdown paragraph text leaf.
    const multiline = "Files changed:\nREADME.md\npackage.json";
    expect(collectReferences(lexBody(multiline), "darwin").map((h) => h.ref.raw)).toEqual([
      "README.md",
      "package.json",
    ]);

    // S2: CJK-prefixed filenames and directories (including CJK + digits) must not strip down to `README.md`, `/README.md`, or `2026/README.md`.
    expect(
      scanLeaf("参考 旧README.md、文档/README.md、文档2026/README.md、R&D/notes.md:12:3 与 请看src/main.ts:42这个文件", "plain", "darwin").map((h) => h.ref.raw),
    ).toEqual([
      "旧README.md",
      "文档/README.md",
      "文档2026/README.md",
      "R&D/notes.md:12:3",
      "src/main.ts:42",
    ]);

    // S3 & S7: enclosing ASCII parentheses/brackets strip cleanly while keeping leading/internal route segments.
    expect(
      scanLeaf(
        "See (README.md), (src/main.ts:42), (src/main.ts), [id].tsx, (auth)/page.tsx, ([id].tsx:5), and (app/(auth)/[id]/page.tsx).",
        "plain",
        "darwin",
      ).map((h) => h.ref.raw),
    ).toEqual([
      "README.md",
      "src/main.ts:42",
      "src/main.ts",
      "[id].tsx",
      "(auth)/page.tsx",
      "[id].tsx:5",
      "app/(auth)/[id]/page.tsx",
    ]);
  });
});
