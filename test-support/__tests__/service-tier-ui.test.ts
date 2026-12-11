import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, test } from "vitest";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { ClaudeFooter } from "../../extensions/claude-code-ui/src/footer.js";
import { CodexFooter } from "../../extensions/codex-ui/src/footer.js";
import { AntigravityFooter } from "../../extensions/antigravity-ui/src/footer.js";
import {
  SERVICE_TIER_STATUS_KEY,
  formatSpeedMenuLabel,
  getSpeedBadgeVariants,
  getSpeedIcon,
  paintStockSpeedBadge,
  paintThemedSpeedBadge,
  type ActiveServiceTier,
  type SpeedIconStyle,
} from "../../shared/ui/service-tier.js";
import type { FooterOptions } from "../../shared/ui/ui-options.js";
import { withEnv } from "../env.js";

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const BARE_RESET_RE = /\x1b\[0?m/;
const NF_MD_BOLT = "\u{F140B}";
const UNICODE_BOLT = "↯";

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

const themeModule = await import(
  pathToFileURL(resolve("node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js")).href
) as {
  loadThemeFromPath: (path: string, mode?: "truecolor" | "256color") => Theme;
  setThemeInstance: (theme: Theme) => void;
  initTheme: (name: string, watch?: boolean) => void;
};

const CODEX_PALETTE = JSON.parse(readFileSync(resolve("extensions/codex-ui/themes/codex-pi.json"), "utf8")) as {
  colors: Record<string, string>;
};
const CLAUDE_PALETTE = JSON.parse(readFileSync(resolve("extensions/claude-code-ui/themes/claude-code.json"), "utf8")) as {
  colors: Record<string, string>;
};
const ANTIGRAVITY_PALETTE = JSON.parse(readFileSync(resolve("extensions/antigravity-ui/themes/antigravity-pi.json"), "utf8")) as {
  colors: Record<string, string>;
};
const themeDir = mkdtempSync(join(tmpdir(), "service-tier-ui-theme-"));
let themeSeq = 0;

function loadCustomTheme(
  basePalette: { colors: Record<string, string> },
  overrides: Record<string, string> = {},
  mode: "truecolor" | "256color" = "truecolor",
): Theme {
  const file = join(themeDir, `theme-${themeSeq++}.json`);
  writeFileSync(file, JSON.stringify({ ...basePalette, colors: { ...basePalette.colors, ...overrides } }));
  const loaded = themeModule.loadThemeFromPath(file, mode);
  themeModule.setThemeInstance(loaded);
  return loaded;
}

afterAll(() => {
  themeModule.initTheme("dark", false);
  rmSync(themeDir, { recursive: true, force: true });
});

function makeFooterOptions(
  speed: { tier: ActiveServiceTier; iconStyle: SpeedIconStyle } | undefined,
  getTheme: () => Theme,
): FooterOptions {
  return {
    cwd: "/tmp/project",
    getModelId: () => "gpt-6.2-sol",
    getThinkingLevel: () => "high",
    getContextUsage: () => ({ percent: 10 }),
    getBranch: () => "main",
    getExtensionStatuses: () => new Map<string, string>(),
    getSpeed: () => speed,
    isBashMode: () => false,
    getKeybindings: () => ({ getKeys: () => ["shift+tab"] } as unknown as Pick<KeybindingsManager, "getKeys">),
    getTheme,
  };
}

describe("shared service-tier badge formatting and NO_COLOR hygiene", () => {
  test("unified nf-md and unicode glyphs keep 1-col single bolt and 2-col double bolt", () => {
    assert.equal(getSpeedIcon("priority", "nf-md"), NF_MD_BOLT);
    assert.equal(getSpeedIcon("ultrafast", "nf-md"), `${NF_MD_BOLT}${NF_MD_BOLT}`);
    assert.equal(visibleWidth(NF_MD_BOLT), 1);
    assert.equal(visibleWidth(`${NF_MD_BOLT}${NF_MD_BOLT}`), 2);
    assert.equal(visibleWidth(UNICODE_BOLT), 1);
    assert.equal(visibleWidth(`${UNICODE_BOLT}${UNICODE_BOLT}`), 2);

    assert.equal(formatSpeedMenuLabel("default", false, "nf-md"), "Standard");
    assert.equal(formatSpeedMenuLabel("priority", false, "nf-md"), `${NF_MD_BOLT} Fast`);
    assert.equal(formatSpeedMenuLabel("ultrafast", true, "nf-md"), `${NF_MD_BOLT}${NF_MD_BOLT} Ultrafast  ✓`);
    assert.equal(formatSpeedMenuLabel("ultrafast", false, "unicode"), `${UNICODE_BOLT}${UNICODE_BOLT} Ultrafast`);

    const fastVariants = getSpeedBadgeVariants("priority", "nf-md");
    assert.ok(fastVariants);
    assert.equal(fastVariants.wide, `${NF_MD_BOLT} fast`);
    assert.equal(fastVariants.compact, `${NF_MD_BOLT} fast`);
    assert.equal(fastVariants.narrow, NF_MD_BOLT);

    const ultraVariants = getSpeedBadgeVariants("ultrafast", "nf-md");
    assert.ok(ultraVariants);
    assert.equal(ultraVariants.wide, `${NF_MD_BOLT}${NF_MD_BOLT} ultrafast`);
    assert.equal(ultraVariants.compact, `${NF_MD_BOLT}${NF_MD_BOLT} ultra`);
    assert.equal(ultraVariants.narrow, `${NF_MD_BOLT}${NF_MD_BOLT}`);
  });

  test("emits zero SGR sequences under NO_COLOR=1 and never emits bare reset sequences in colored mode", () => {
    const theme = loadCustomTheme(CODEX_PALETTE);
    withEnv({ NO_COLOR: "1" }, () => {
      for (const tier of ["priority", "ultrafast"] as const) {
        for (const variant of ["wide", "compact", "narrow"] as const) {
          const themed = paintThemedSpeedBadge(tier, variant, theme, "nf-md");
          assert.equal(ANSI_RE.test(themed), false);
          ANSI_RE.lastIndex = 0;
        }
        const stock = paintStockSpeedBadge(tier, 100, "nf-md");
        assert.ok(stock);
        assert.equal(ANSI_RE.test(stock), false);
        ANSI_RE.lastIndex = 0;
      }
    });

    withEnv({ NO_COLOR: undefined }, () => {
      for (const tier of ["priority", "ultrafast"] as const) {
        for (const variant of ["wide", "compact", "narrow"] as const) {
          const themed = paintThemedSpeedBadge(tier, variant, theme, "nf-md");
          assert.equal(BARE_RESET_RE.test(themed), false);
        }
        const stock = paintStockSpeedBadge(tier, 100, "nf-md");
        assert.ok(stock);
        assert.equal(BARE_RESET_RE.test(stock), false);
      }
    });
  });
});

describe("CodexFooter and ClaudeFooter speed badge layout, widths, and cache invalidation", () => {
  test("Standard tier renders byte-identically to no-speed baseline on both CodexFooter and ClaudeFooter", () => {
    const codexTheme = loadCustomTheme(CODEX_PALETTE);
    const codexBaseline = new CodexFooter(makeFooterOptions(undefined, () => codexTheme));
    const codexNoSpeed = new CodexFooter({ ...makeFooterOptions(undefined, () => codexTheme), getSpeed: undefined });
    for (const width of [120, 76, 48, 36]) {
      assert.deepEqual(codexBaseline.render(width), codexNoSpeed.render(width));
    }

    const claudeTheme = loadCustomTheme(CLAUDE_PALETTE);
    const claudeBaseline = new ClaudeFooter(makeFooterOptions(undefined, () => claudeTheme));
    const claudeNoSpeed = new ClaudeFooter({ ...makeFooterOptions(undefined, () => claudeTheme), getSpeed: undefined });
    for (const width of [120, 76, 48, 36]) {
      assert.deepEqual(claudeBaseline.render(width), claudeNoSpeed.render(width));
    }

    const agTheme = loadCustomTheme(ANTIGRAVITY_PALETTE);
    const agBaseline = new AntigravityFooter(makeFooterOptions(undefined, () => agTheme));
    const agNoSpeed = new AntigravityFooter({ ...makeFooterOptions(undefined, () => agTheme), getSpeed: undefined });
    for (const width of [120, 76, 48, 36]) {
      assert.deepEqual(agBaseline.render(width), agNoSpeed.render(width));
    }
  });

  test("fits within every width from 120 down to 0, never splits double bolt, and protects Claude left hint", () => {
    const codexTheme = loadCustomTheme(CODEX_PALETTE);
    const claudeTheme = loadCustomTheme(CLAUDE_PALETTE);
    const agTheme = loadCustomTheme(ANTIGRAVITY_PALETTE);

    for (const tier of ["priority", "ultrafast"] as const) {
      const codex = new CodexFooter(makeFooterOptions({ tier, iconStyle: "nf-md" }, () => codexTheme));
      const claude = new ClaudeFooter(makeFooterOptions({ tier, iconStyle: "nf-md" }, () => claudeTheme));
      const antigravity = new AntigravityFooter(makeFooterOptions({ tier, iconStyle: "nf-md" }, () => agTheme));

      for (const width of [120, 76, 48, 36, 12, 2, 1, 0]) {
        const codexLines = codex.render(width);
        for (const [idx, line] of codexLines.entries()) {
          assert.ok(visibleWidth(line) <= width, `CodexFooter exceeded width ${width}: ${stripAnsi(line)}`);
          if (idx > 0) {
            assert.equal(BARE_RESET_RE.test(line), false);
          }
        }
        const codexPlain = codexLines.map(stripAnsi).join("\n");
        if (tier === "ultrafast" && codexPlain.includes(NF_MD_BOLT)) {
          assert.ok(codexPlain.includes(`${NF_MD_BOLT}${NF_MD_BOLT}`), `CodexFooter truncated double bolt at width ${width}`);
        }

        const claudeLines = claude.render(width);
        for (const [idx, line] of claudeLines.entries()) {
          assert.ok(visibleWidth(line) <= width, `ClaudeFooter exceeded width ${width}: ${stripAnsi(line)}`);
          if (idx > 0) {
            assert.equal(BARE_RESET_RE.test(line), false);
          }
        }
        const claudePlain = claudeLines.map(stripAnsi).join("\n");
        if (tier === "ultrafast" && claudePlain.includes(NF_MD_BOLT)) {
          assert.ok(claudePlain.includes(`${NF_MD_BOLT}${NF_MD_BOLT}`), `ClaudeFooter truncated double bolt at width ${width}`);
        }

        const agLines = antigravity.render(width);
        for (const [idx, line] of agLines.entries()) {
          assert.ok(visibleWidth(line) <= width, `AntigravityFooter exceeded width ${width}: ${stripAnsi(line)}`);
          if (idx > 0) {
            assert.equal(BARE_RESET_RE.test(line), false);
          }
        }
        const agPlain = agLines.map(stripAnsi).join("\n");
        if (tier === "ultrafast" && agPlain.includes(NF_MD_BOLT)) {
          assert.ok(agPlain.includes(`${NF_MD_BOLT}${NF_MD_BOLT}`), `AntigravityFooter truncated double bolt at width ${width}`);
        }
      }

      const codexWide = stripAnsi(codex.render(120)[0] ?? "");
      assert.ok(codexWide.includes(tier === "ultrafast" ? `${NF_MD_BOLT}${NF_MD_BOLT} ultrafast` : `${NF_MD_BOLT} fast`));

      const claudeWide = stripAnsi(claude.render(120)[0] ?? "");
      assert.ok(claudeWide.includes("thinking:"));
      assert.ok(claudeWide.includes(tier === "ultrafast" ? `${NF_MD_BOLT}${NF_MD_BOLT} ultrafast` : `${NF_MD_BOLT} fast`));

      const agWide = stripAnsi(antigravity.render(120)[0] ?? "");
      assert.ok(agWide.includes(tier === "ultrafast" ? `${NF_MD_BOLT}${NF_MD_BOLT} ultrafast` : `${NF_MD_BOLT} fast`));

      const codex1 = stripAnsi(codex.render(1).join("\n"));
      const claude1 = stripAnsi(claude.render(1).join("\n"));
      const ag1 = stripAnsi(antigravity.render(1).join("\n"));
      if (tier === "ultrafast") {
        assert.equal(codex1.includes(NF_MD_BOLT), false);
        assert.equal(claude1.includes(NF_MD_BOLT), false);
        assert.equal(ag1.includes(NF_MD_BOLT), false);
      }
    }
  });

  test("invalidates mounted CodexFooter and ClaudeFooter caches when warning/text tokens or NO_COLOR change", () => {
    let activeCodexTheme = loadCustomTheme(CODEX_PALETTE, { warning: "#ffaa00", text: "#eeeeee" });
    const mountedCodex = new CodexFooter(
      makeFooterOptions({ tier: "ultrafast", iconStyle: "nf-md" }, () => activeCodexTheme),
    );
    const initialCodex = mountedCodex.render(120);
    assert.ok(initialCodex.join("\n").includes("38;2;255;170;0m"));

    activeCodexTheme = loadCustomTheme(CODEX_PALETTE, { warning: "#00ff88", text: "#eeeeee" });
    const freshCodex = new CodexFooter(
      makeFooterOptions({ tier: "ultrafast", iconStyle: "nf-md" }, () => activeCodexTheme),
    );
    assert.deepEqual(mountedCodex.render(120), freshCodex.render(120));
    assert.ok(mountedCodex.render(120).join("\n").includes("38;2;0;255;136m"));

    withEnv({ NO_COLOR: "1" }, () => {
      const freshNoColor = new CodexFooter(
        makeFooterOptions({ tier: "ultrafast", iconStyle: "nf-md" }, () => activeCodexTheme),
      );
      assert.deepEqual(mountedCodex.render(120), freshNoColor.render(120));
    });

    let activeClaudeTheme = loadCustomTheme(CLAUDE_PALETTE, { warning: "#ffaa00", text: "#eeeeee" });
    const mountedClaude = new ClaudeFooter(
      makeFooterOptions({ tier: "ultrafast", iconStyle: "nf-md" }, () => activeClaudeTheme),
    );
    const initialClaude = mountedClaude.render(120);
    assert.ok(initialClaude.join("\n").includes("38;2;255;170;0m"));

    activeClaudeTheme = loadCustomTheme(CLAUDE_PALETTE, { warning: "#00ccff", text: "#ffffff" });
    const freshClaude = new ClaudeFooter(
      makeFooterOptions({ tier: "ultrafast", iconStyle: "nf-md" }, () => activeClaudeTheme),
    );
    assert.deepEqual(mountedClaude.render(120), freshClaude.render(120));
    assert.ok(mountedClaude.render(120).join("\n").includes("38;2;0;204;255m"));

    withEnv({ NO_COLOR: "1" }, () => {
      const freshNoColor = new ClaudeFooter(
        makeFooterOptions({ tier: "ultrafast", iconStyle: "nf-md" }, () => activeClaudeTheme),
      );
      assert.deepEqual(mountedClaude.render(120), freshNoColor.render(120));
    });

    let activeAgTheme = loadCustomTheme(ANTIGRAVITY_PALETTE, { warning: "#ffaa00", text: "#eeeeee" });
    const mountedAg = new AntigravityFooter(
      makeFooterOptions({ tier: "ultrafast", iconStyle: "nf-md" }, () => activeAgTheme),
    );
    const initialAg = mountedAg.render(120);
    assert.ok(initialAg.join("\n").includes("38;2;255;170;0m"));

    activeAgTheme = loadCustomTheme(ANTIGRAVITY_PALETTE, { warning: "#00ccff", text: "#ffffff" });
    const freshAg = new AntigravityFooter(
      makeFooterOptions({ tier: "ultrafast", iconStyle: "nf-md" }, () => activeAgTheme),
    );
    assert.deepEqual(mountedAg.render(120), freshAg.render(120));
    assert.ok(mountedAg.render(120).join("\n").includes("38;2;0;204;255m"));

    withEnv({ NO_COLOR: "1" }, () => {
      const freshNoColor = new AntigravityFooter(
        makeFooterOptions({ tier: "ultrafast", iconStyle: "nf-md" }, () => activeAgTheme),
      );
      assert.deepEqual(mountedAg.render(120), freshNoColor.render(120));
    });
  });

  test("emits zero SGR sequences on every rendered footer line under NO_COLOR=1 (S9)", () => {
    const codexTheme = loadCustomTheme(CODEX_PALETTE);
    const claudeTheme = loadCustomTheme(CLAUDE_PALETTE);
    const agTheme = loadCustomTheme(ANTIGRAVITY_PALETTE);

    withEnv({ NO_COLOR: "1" }, () => {
      for (const bashMode of [false, true]) {
        const codexOpts: FooterOptions = {
          ...makeFooterOptions({ tier: "ultrafast", iconStyle: "nf-md" }, () => codexTheme),
          isBashMode: () => bashMode,
          getRate: () => "12.3 t/s",
          getExtensionStatuses: () => new Map([["status", "working"]]),
        };
        const claudeOpts: FooterOptions = {
          ...makeFooterOptions({ tier: "ultrafast", iconStyle: "nf-md" }, () => claudeTheme),
          isBashMode: () => bashMode,
          getRate: () => "12.3 t/s",
          getExtensionStatuses: () => new Map([["status", "working"]]),
        };
        const agOpts: FooterOptions = {
          ...makeFooterOptions({ tier: "ultrafast", iconStyle: "nf-md" }, () => agTheme),
          isBashMode: () => bashMode,
          getRate: () => "12.3 t/s",
          getExtensionStatuses: () => new Map([["status", "working"]]),
        };
        const codex = new CodexFooter(codexOpts);
        const claude = new ClaudeFooter(claudeOpts);
        const antigravity = new AntigravityFooter(agOpts);

        for (const width of [120, 48, 36]) {
          for (const line of codex.render(width)) {
            assert.equal(ANSI_RE.test(line), false, `CodexFooter emitted ANSI under NO_COLOR=1 at ${width}: ${JSON.stringify(line)}`);
            ANSI_RE.lastIndex = 0;
          }
          for (const line of claude.render(width)) {
            assert.equal(ANSI_RE.test(line), false, `ClaudeFooter emitted ANSI under NO_COLOR=1 at ${width}: ${JSON.stringify(line)}`);
            ANSI_RE.lastIndex = 0;
          }
          for (const line of antigravity.render(width)) {
            assert.equal(ANSI_RE.test(line), false, `AntigravityFooter emitted ANSI under NO_COLOR=1 at ${width}: ${JSON.stringify(line)}`);
            ANSI_RE.lastIndex = 0;
          }
        }
      }
    });
  });

  test("prevents Stock Pi status-line truncation from splitting double bolt when another extension status occupies 43 cols (S10)", () => {
    const width = 48;
    const badge = paintStockSpeedBadge("ultrafast", width, "unicode");
    assert.ok(badge);

    // Reproduce Stock Pi FooterComponent's exact alphabetical join + truncateToWidth(..., "...")
    // Including underscore-prefixed `_progress` and space-prefixed status keys.
    for (const siblingKey of ["_progress", " space-key", "!bang", "a-other-extension"]) {
      const statuses = new Map<string, string>([
        [siblingKey, "x".repeat(43)],
        [SERVICE_TIER_STATUS_KEY, badge],
      ]);
      const sortedLine = Array.from(statuses.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, text]) => text)
        .join(" ");
      const rendered = stripAnsi(truncateToWidth(sortedLine, width, "..."));
      assert.ok(visibleWidth(rendered) <= width);
      assert.ok(rendered.includes(`${UNICODE_BOLT}${UNICODE_BOLT}`), `Stock Pi split double bolt for sibling key ${siblingKey}: ${rendered}`);
    }

    // Ultra-narrow terminal (< 5 cols) omits ultrafast stock badge cleanly instead of risking truncation to single bolt
    assert.equal(paintStockSpeedBadge("ultrafast", 4, "nf-md"), undefined);
    assert.ok(paintStockSpeedBadge("ultrafast", 5, "nf-md"));
  });
});
