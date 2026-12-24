import { describe, expect, test } from "vitest";
import { Markdown, stripTerminalSequences, type AutocompleteProvider } from "@earendil-works/pi-tui";
import { SkillCatalog, type SkillRecord } from "../src/catalog.js";
import { findMentions, getActiveTriggerContext, wrapMentionsAsInlineCode } from "../src/grammar.js";
import { createAutocompleteController } from "../src/provider.js";

function makeCatalogMap(records: SkillRecord[]): Map<string, SkillRecord> {
  return new Map(records.map((r) => [r.name, r]));
}

const sampleSkills: SkillRecord[] = [
  {
    name: "log-analyzer",
    description: "Analyze service logs and root causes",
    location: "/skills/log-analyzer/SKILL.md",
    baseDir: "/skills/log-analyzer",
    scope: "project",
    manualOnly: false,
  },
  {
    name: "report-gen",
    description: "Generate structured incident reports",
    location: "/skills/report-gen/SKILL.md",
    baseDir: "/skills/report-gen",
    scope: "user",
    manualOnly: false,
  },
  {
    name: "manual-audit",
    description: "Security checklist",
    location: "/skills/manual-audit/SKILL.md",
    baseDir: "/skills/manual-audit",
    scope: "project",
    manualOnly: true,
  },
];

const sampleMap = makeCatalogMap(sampleSkills);

const noopProvider: AutocompleteProvider = {
  triggerCharacters: ["@"],
  async getSuggestions() {
    return null;
  },
  applyCompletion(lines, cursorLine, cursorCol) {
    return { lines, cursorLine, cursorCol };
  },
};

function makeFakeCatalog(records: SkillRecord[]): SkillCatalog {
  const catalog = new SkillCatalog(() => []);
  catalog.snapshot = () => makeCatalogMap(records);
  return catalog;
}

describe("inline-skills grammar", () => {
  test("detects multiple mentions across English and CJK-adjacent prose", () => {
    const text = "先用$log-analyzer分析日志，再用（$report-gen、＄manual-audit）生成报告。";
    const spans = findMentions(text, sampleMap);
    expect(spans.map((s) => s.name)).toEqual(["log-analyzer", "report-gen", "manual-audit"]);
    expect(spans.map((s) => text.slice(s.start, s.end))).toEqual([
      "$log-analyzer",
      "$report-gen",
      "＄manual-audit",
    ]);
    expect(spans[2]?.manualOnly).toBe(true);
  });

  test("trims trailing sentence punctuation while ignoring unknown tokens and false positives", () => {
    const text = [
      "Run $log-analyzer. Ignore $PATH $100 US$100 https://example.com/中$log-analyzer",
      "Ignore `$report-gen` and ``$log-analyzer`` and \\$report-gen and $$log-analyzer and $log-analyzer$",
      "Ignore ￥log-analyzer as activation sigil",
      "```bash",
      "$log-analyzer",
      "```",
      "~~~md",
      "$report-gen",
      "~~~",
      "End with $report-gen!",
    ].join("\n");

    const spans = findMentions(text, sampleMap);
    expect(spans.map((s) => s.name)).toEqual(["log-analyzer", "report-gen"]);
  });

  test("skips entire bash draft starting with bang", () => {
    expect(findMentions("!grep $log-analyzer app.log", sampleMap)).toEqual([]);
    expect(getActiveTriggerContext(["!grep $lo"], 0, 9)).toBeNull();
  });

  test("does not match partial prefix when followed by extra skill token chars", () => {
    const map = makeCatalogMap([{ ...sampleSkills[0]!, name: "log" }]);
    expect(findMentions("use $log-v2 here", map)).toEqual([]);
  });

  test("ignores blockquoted list-item fenced code, over-indented closing fences, triple-backtick inline code, and CJK-iteration URLs", () => {
    const text = [
      "> ```sh",
      "> echo $log-analyzer",
      "> ```",
      "> - ~~~sh",
      ">   \t~~~",
      ">   echo $log-analyzer",
      ">   ~~~",
      "- ~~~sh",
      "  example",
      "> Use $manual-audit",
      "- ```echo ok```",
      "- Use $report-gen",
      "`first line",
      "$log-analyzer`",
      "见 https://x.com，接着用$log-analyzer",
      "但忽略 https://x.com/Ａ中$report-gen 与 https://x.com/佐々木$report-gen",
    ].join("\n");

    const spans = findMentions(text, sampleMap);
    expect(spans.map((s) => s.name)).toEqual(["manual-audit", "report-gen", "log-analyzer"]);
    expect(getActiveTriggerContext(["> ```sh", "> echo $lo"], 1, 10)).toBeNull();
    expect(getActiveTriggerContext(["> - ~~~sh", ">   \t~~~", ">   echo $re"], 2, 12)).toBeNull();
    expect(getActiveTriggerContext(["- ~~~sh", "  example", "> Use $re"], 2, 9)?.prefix).toBe("$re");
    expect(getActiveTriggerContext(["- ~~~sh", "  example", "- Use $re"], 2, 9)?.prefix).toBe("$re");
    expect(getActiveTriggerContext(["`multi", "$lo`"], 1, 3)).toBeNull();
    expect(getActiveTriggerContext(["https://x.com/佐々木$re"], 0, 20)).toBeNull();
  });

  test("scans 4,000 fenced lines in linear time without quadratic slowdown", () => {
    const bigFenced = ["```sh", ...Array.from({ length: 4000 }, () => "echo $log-analyzer"), "```", "use $report-gen"].join("\n");
    const t0 = performance.now();
    const spans = findMentions(bigFenced, sampleMap);
    const elapsedMs = performance.now() - t0;
    expect(spans.map((s) => s.name)).toEqual(["report-gen"]);
    expect(elapsedMs).toBeLessThan(100);
  });

  test("preserves fullwidth ＄ sigil when wrapping mentions as inline code", () => {
    expect(wrapMentionsAsInlineCode("直接输入 ＄log-analyzer 测试", sampleMap)).toBe("直接输入 `＄log-analyzer` 测试");
  });

  test("wraps resolved mentions as inline code so pi-tui Markdown avoids inline LaTeX corruption", () => {
    const mdTheme = {
      heading: (t: string) => t,
      link: (t: string) => t,
      linkUrl: (t: string) => t,
      code: (t: string) => `<CODE:${t}>`,
      codeBlock: (t: string) => t,
      codeBlockBorder: (t: string) => t,
      quote: (t: string) => t,
      quoteBorder: (t: string) => t,
      hr: (t: string) => t,
      listBullet: (t: string) => t,
      bold: (t: string) => `<BOLD:${t}>`,
      italic: (t: string) => t,
      strikethrough: (t: string) => t,
      underline: (t: string) => t,
    };

    const single = wrapMentionsAsInlineCode("只用 $log-analyzer 检查 **加粗**", sampleMap);
    const renderedSingle = stripTerminalSequences(new Markdown(single, 0, 0, mdTheme).render(80).join("\n"));
    expect(renderedSingle).toContain("<CODE:$log-analyzer>");
    expect(renderedSingle).toContain("<BOLD:加粗>");
    expect(renderedSingle).not.toContain("**加粗**");

    const dualCjk = wrapMentionsAsInlineCode("先用$log-analyzer分析，再用$report-gen总结", sampleMap);
    const renderedDual = stripTerminalSequences(new Markdown(dualCjk, 0, 0, mdTheme).render(80).join("\n"));
    expect(renderedDual).toContain("<CODE:$log-analyzer>");
    expect(renderedDual).toContain("<CODE:$report-gen>");
  });
});

describe("inline-skills autocomplete provider", () => {
  test("supports $, fullwidth ＄, and Chinese IME ￥ normalization with smart spacing", async () => {
    const ctrl = createAutocompleteController(makeFakeCatalog(sampleSkills));
    const provider = ctrl.wrap(noopProvider);
    expect(provider.triggerCharacters).toEqual(expect.arrayContaining(["@", "$", "＄", "￥"]));

    const signal = new AbortController().signal;
    const res = await provider.getSuggestions(["先用￥lo分析"], 0, 5, { signal });
    expect(res?.prefix).toBe("￥lo");
    expect(res?.items[0]?.value).toBe("$log-analyzer");

    // Inserting before CJK char adds no extra space
    const appliedCjk = provider.applyCompletion(["先用￥lo分析"], 0, 5, res!.items[0]!, res!.prefix);
    expect(appliedCjk.lines[0]).toBe("先用$log-analyzer分析");
    expect(appliedCjk.cursorCol).toBe("先用$log-analyzer".length);

    // Inserting mid-token replaces trailing token fragment cleanly
    const midRes = await provider.getSuggestions(["use $re-old next"], 0, 7, { signal });
    expect(midRes?.items[0]?.value).toBe("$report-gen");
    const appliedMid = provider.applyCompletion(["use $re-old next"], 0, 7, midRes!.items[0]!, midRes!.prefix);
    expect(appliedMid.lines[0]).toBe("use $report-gen next");

    // Inserting before sentence punctuation or Markdown closing markers preserves them without extra space
    const periodRes = await provider.getSuggestions(["Use $lo."], 0, 7, { signal });
    expect(periodRes?.items[0]?.value).toBe("$log-analyzer");
    const appliedPeriod = provider.applyCompletion(["Use $lo."], 0, 7, periodRes!.items[0]!, periodRes!.prefix);
    expect(appliedPeriod.lines[0]).toBe("Use $log-analyzer.");

    const italicRes = await provider.getSuggestions(["_Use $lo_"], 0, 8, { signal });
    expect(italicRes?.items[0]?.value).toBe("$log-analyzer");
    const appliedItalic = provider.applyCompletion(["_Use $lo_"], 0, 8, italicRes!.items[0]!, italicRes!.prefix);
    expect(appliedItalic.lines[0]).toBe("_Use $log-analyzer_");
  });

  test("closes menu on unique exact match, ignores $PATH/$100, and clears Esc suppression after line clear or text edit", async () => {
    const ctrl = createAutocompleteController(makeFakeCatalog(sampleSkills));
    const provider = ctrl.wrap(noopProvider);
    const signal = new AbortController().signal;

    expect(await provider.getSuggestions(["$log-analyzer"], 0, 13, { signal })).toBeNull();
    expect(await provider.getSuggestions(["$PATH"], 0, 5, { signal })).toBeNull();
    expect(await provider.getSuggestions(["$100"], 0, 4, { signal })).toBeNull();

    // CJK backspace re-trigger works until Esc suppresses the same sigil anchor — including mid-query
    expect(ctrl.shouldSupplementTrigger(["先用$log-analyze"], 0, 14, true)).toBe(true);
    ctrl.notifyEscape(["先用$log-analyze"], 0, 14);
    expect(ctrl.shouldSupplementTrigger(["先用$log-analyz"], 0, 13, true)).toBe(false);
    expect(await provider.getSuggestions(["先用$log-analyz"], 0, 13, { signal })).toBeNull();

    // Clearing line (Ctrl+U) and typing a new mention at the SAME line & col re-enables suggestions
    expect(ctrl.shouldSupplementTrigger([""], 0, 0, true)).toBe(false);
    expect(ctrl.shouldSupplementTrigger(["再用$lo"], 0, 5, true)).toBe(true);
    const reopened = await provider.getSuggestions(["再用$lo"], 0, 5, { signal });
    expect(reopened?.items[0]?.value).toBe("$log-analyzer");

    // Non-whitespace ASCII punctuation boundaries (use($lo, Next,$lo) supplement trigger even with cjkAutoTrigger=false
    expect(ctrl.shouldSupplementTrigger(["use($lo"], 0, 7, false)).toBe(true);
    expect(ctrl.shouldSupplementTrigger(["Next,$lo"], 0, 8, false)).toBe(true);
    expect(ctrl.shouldSupplementTrigger(["先用$lo"], 0, 5, false)).toBe(false);
  });

  test("deprioritizes skills already used in draft and tags manual-only skills", async () => {
    const ctrl = createAutocompleteController(makeFakeCatalog(sampleSkills));
    const provider = ctrl.wrap(noopProvider);
    const signal = new AbortController().signal;

    const res = await provider.getSuggestions(["$log-analyzer $"], 0, 15, { signal });
    expect(res?.items.at(-1)?.value).toBe("$log-analyzer");
    expect(res?.items.at(-1)?.description).toContain("(in use)");
    const manualItem = res?.items.find((item) => item.value === "$manual-audit");
    expect(manualItem?.description).toContain("manual");
  });

  test("guards @ file completions starting with $ or ＄ while preserving trigger, quotes, directories, @types, and !demo", async () => {
    const fileItems = [
      { value: "@$tiny-audit", label: "$tiny-audit", trigger: "@", description: "file" },
      { value: '@"$tiny audit.txt"', label: "$tiny audit.txt", trigger: "@" },
      { value: "@＄tiny-audit", label: "＄tiny-audit", trigger: "@" },
      { value: '@"＄tiny audit"', label: "＄tiny audit", trigger: "@" },
      { value: "@$tiny-audit/", label: "$tiny-audit/", trigger: "@" },
      { value: "@./$tiny-audit/global.d.ts", label: "global.d.ts", trigger: "@" },
      { value: "@@types/global.d.ts", label: "@types/global.d.ts", trigger: "@" },
      { value: "@./!demo", label: "!demo", trigger: "@" },
      { value: "@$no-trigger", label: "$no-trigger" },
    ];
    const fileProvider: AutocompleteProvider = {
      triggerCharacters: ["@"],
      async getSuggestions(_lines, _line, _col) {
        return { prefix: "@tiny", items: fileItems };
      },
      applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
        const line = lines[cursorLine] ?? "";
        const before = line.slice(0, cursorCol - prefix.length);
        const after = line.slice(cursorCol);
        const inserted = item.trigger && item.value.startsWith(item.trigger)
          ? item.value.slice(item.trigger.length)
          : item.value;
        const next = [...lines];
        next[cursorLine] = `${before}${inserted}${after}`;
        return { lines: next, cursorLine, cursorCol: before.length + inserted.length };
      },
    };
    const ctrl = createAutocompleteController(makeFakeCatalog([
      ...sampleSkills,
      {
        name: "tiny-audit",
        description: "Tiny audit skill",
        location: "/skills/tiny-audit/SKILL.md",
        baseDir: "/skills/tiny-audit",
        scope: "project",
        manualOnly: false,
      },
    ]));
    const provider = ctrl.wrap(fileProvider);
    const signal = new AbortController().signal;

    const res = await provider.getSuggestions(["@tiny tail"], 0, 5, { signal });
    expect(res?.prefix).toBe("@tiny");
    expect(res?.items.map((item) => item.value)).toEqual([
      "@./$tiny-audit",
      '@"./$tiny audit.txt"',
      "@./＄tiny-audit",
      '@"./＄tiny audit"',
      "@./$tiny-audit/",
      "@./$tiny-audit/global.d.ts",
      "@@types/global.d.ts",
      "@./!demo",
      "@$no-trigger",
    ]);
    // Trigger and metadata survive copying untouched; source items are not mutated.
    expect(res?.items[0]).toEqual({ value: "@./$tiny-audit", label: "$tiny-audit", trigger: "@", description: "file" });
    expect(fileItems[0]?.value).toBe("@$tiny-audit");

    // Accepting the guarded file candidate preserves trailing text after cursor and never triggers skill syntax.
    const applied = provider.applyCompletion(["@tiny tail"], 0, 5, res!.items[0]!, res!.prefix);
    expect(applied.lines[0]).toBe("./$tiny-audit tail");
    expect(findMentions(applied.lines[0]!, makeCatalogMap([{
      name: "tiny-audit",
      description: "Tiny audit skill",
      location: "/skills/tiny-audit/SKILL.md",
      baseDir: "/skills/tiny-audit",
      scope: "project",
      manualOnly: false,
    }]))).toEqual([]);

    // Stale cross-source accept: skill item must not overwrite an @file or /cmd query, and vice versa.
    const skillRes = await provider.getSuggestions(["$rep"], 0, 4, { signal });
    expect(skillRes?.items[0]?.value).toBe("$report-gen");
    const staleSkillOnFile = provider.applyCompletion(["@tiny-au"], 0, 8, skillRes!.items[0]!, "@tiny-au");
    expect(staleSkillOnFile).toEqual({ lines: ["@tiny-au"], cursorLine: 0, cursorCol: 8 });
    const staleSkillOnSlash = provider.applyCompletion(["/help"], 0, 5, skillRes!.items[0]!, "/help");
    expect(staleSkillOnSlash).toEqual({ lines: ["/help"], cursorLine: 0, cursorCol: 5 });

    const staleFileOnSkill = provider.applyCompletion(["$rep"], 0, 4, res!.items[0]!, "$rep");
    expect(staleFileOnSkill).toEqual({ lines: ["$rep"], cursorLine: 0, cursorCol: 4 });
  });
});
