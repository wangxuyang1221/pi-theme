# pi-theme

[简体中文](README.md) | English

Three independently installable terminal UI plugins for [Pi Coding Agent](https://github.com/earendil-works/pi). Each plugin ships its own layout and palette.

## Requirements

- Linux or macOS. Native Windows is not supported.
- Node.js `>=22.19.0` and pnpm `11.9.0`.
- Pi `1.11.0`. Development and peer dependencies pin this version. Other versions need separate validation. When installing from a local path, also confirm the launched host matches via `pi --version`.
- A terminal with 24-bit color is recommended. Under GNU `screen`, Pi `1.11.0` defaults to 256 colors unless `PI_TRUE_COLOR=1` or `terminal.trueColor` is set.
- If you maintain custom OpenRouter chat-completions image entries in `models.json`, update `"api": "openrouter-images"` to `"openrouter-chat-images"` when upgrading to Pi `1.8.0` or later (`openrouter-images` now targets `POST /images`).

## Install

Build the workspace, then install one UI plugin. Each UI plugin owns the editor, footer and tool renderers, so enable one per Pi session.

```bash
git clone https://github.com/wangxuyang1221/pi-theme.git
cd pi-theme
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
```

| Plugin | Theme | Install from the repository root |
| --- | --- | --- |
| Codex UI | `codex-pi` | `pi install "$PWD/extensions/codex-ui"` |
| Claude Code UI | `claude-code` | `pi install "$PWD/extensions/claude-code-ui"` |
| Antigravity UI | `antigravity-pi` | `pi install "$PWD/extensions/antigravity-ui"` |
| Inline Skills | — (theme-less, works standalone or with either UI) | `pi install "$PWD/extensions/inline-skills"` |
| Fast Mode | — (theme-less, works with Stock Pi or either UI) | `pi install "$PWD/extensions/fast-mode"` |
| File Opener | — (theme-less, works with Stock Pi or any UI) | `pi install "$PWD/extensions/file-opener"` |

Restart Pi to use the selected interface. Pi keeps a reference to the installed directory. After pulling changes, rebuild the selected plugin with `pnpm run build:codex-ui`, `pnpm run build:claude-code-ui`, `pnpm run build:antigravity-ui`, `pnpm run build:inline-skills`, `pnpm run build:fast-mode`, or `pnpm run build:file-opener` and restart Pi.

To switch plugins, use `pi list` to find the installed source, remove it with `pi remove <source>`, then install the other plugin and restart Pi. The theme picker changes colors within the loaded interface.

## Everyday use

| Action | Command or input |
| --- | --- |
| Inspect the latest codemode call | `/inspect` |
| Expand tool output | `Ctrl+O` by default, following Pi's `app.tools.expand` binding |
| Copy the latest completed reply's body | Submit `/copy` in the editor |
| Activate one or more skills anywhere in a prompt (with `inline-skills`) | Type `$<skill-name>` (also supports fullwidth `＄` and IME `￥` completion); configure with `/inline-skills style fg\|chip\|none` and `/inline-skills bar on\|off` |
| Switch Fast / Ultrafast service tiers on ChatGPT subscription models (with `fast-mode`) | Enabled at Fast by default on supported ChatGPT subscription models; run `/fast` to pick from tiers available to the active account and model, or use `/fast off\|fast\|ultra\|status` and `--service-tier default\|priority\|ultrafast` |
| Open local file references from assistant replies with line/column jump (with `file-opener`) | Zero-config uses OS defaults; click plain paths, inline code, or Markdown local links (`:line`, `:line:col`, `#Lline`, `:line-end`) or run `/open` (`/open config\|status\|reload`); customize editors and extensions in `~/.pi/agent/file-opener.json` |

### Antigravity UI

The `antigravity-ui` plugin provides an Antigravity CLI-inspired Prompt Cockpit layout with the Material Dark `antigravity-pi` palette.

- **Prism welcome header**: borderless 5-line half-block prism **`A`** emblem paired with `Welcome to Pi vX`, model/thinking status, working directory with `⎇ branch`, and blue-key / gray-label hints; collapses cleanly to a 2-line emblem-free header below 60 columns.
- **Live-status prompt dividers and `!` / `!!` shell mode**: transparent composer with `>` prompt framed by top and bottom `─` dividers; the top divider embeds a 6-cell gradient thinking meter (`thinking ▰▰▰▰▱▱ high`, shifting the full rule to a static prism gradient on `max`) plus scroll and shell badges (`! shell` and no-context `!! shell · no context`), while the bottom divider displays remaining context as a Horizon gradient waterline with a 5-tier phase dial (`◑ 58% · 116k`, or dashed `◌ compacted · —` after `/compact`); long drafts automatically trigger Yield-to-Text (collapsing top thinking to its meter, folding healthy bottom context to the dial glyph, and hiding footer hints without reflowing left/speed badges, while retaining `≤30%` alerts).
- **Running-light working indicator and badge-safe footer**: unidirectional blue running-light progress bar (`━`/`─` weight sweep under `NO_COLOR=1`, static `▴` under `REDUCED_MOTION=1`) with elapsed timer, streamed tokens, live receive rate, and `esc Interrupt`; footer uses a discrete candidate cascade for model, atomic `fast-mode` badges (never splitting double bolts), workspace/branch, and key hints.
- **Messages and tools**: user history messages use transparent `userMessageBg` to replace the host's 3-row solid slab with a compact full-width `#232934` Razor Strip (`▎ > `) framed by a continuous Google Blue left rail (spanning multiline text, inline code, internal blank lines, wrapped continuations, and lists while leaving fenced code blocks native and degrading to literal `> ` under `NO_COLOR=1`); assistant replies start with `✦ `, thinking blocks with `✧ ` (`✧ Thinking · <key> to show` when collapsed); Read/Explore/Bash/Edit/Write/MCP/Codemode share unified `▹` / `▸` / `✕` / `⊘` status markers and `  │ ` body rails, with diff row highlights starting cleanly to the right of the rail.

### Claude Code UI

The `claude-code-ui` plugin provides a Claude Code 2.x terminal layout with a dark palette for translucent terminals.

- **Welcome card**: two-column terracotta rounded box with the pixel-block Clawd mascot, real Pi shortcuts, model/thinking status, working directory, and Git branch; collapses cleanly to one column below 78 columns.
- **Composer and `!` bash mode**: transparent double-hairline composer with a `❯ ` prompt; typing `!` switches the hairlines, prompt, and footer hint to bash-mode pink in real time.
- **Working indicator and footer**: terracotta spinner with a left-to-right shimmer verb and `(esc to interrupt · elapsed · ↓ N tokens)` above the editor (following Pi's `app.interrupt` binding, `esc` by default); footer pairs Pi's `app.thinking.cycle` (`Shift+Tab` by default) thinking indicator (`⏵⏵ thinking: <level>`) and `app.interrupt` bash-cancel hint on the left with model, Git branch, remaining context percentage, and live receive rate on the right.
- **Messages and tools**: user messages start with `❯ `, assistant prose starts with `● `, thinking renders under `∴ Thinking…` in muted italic (following Pi's `app.thinking.toggle` binding when collapsed, `∴ Thinking… (ctrl+t to expand)` by default), and tools render as `● Read(path)` / `● Read N files`, `● Bash(cmd)`, `● Update(path)` (`Added X lines, removed Y lines` + diff), `● Write(path)` (`Wrote N lines to ...`), `Search`/`Glob`/`List`, plus themed direct MCP (`● server/tool(args) · Status`), MCP resource tools, `ToolSearch`, and `● Code Mode` trees with a rounded `/inspect` overlay using `  ⎿  ` connectors.

### Codex UI

`codex-ui` aligns with Codex CLI v0.172.0 while keeping Pi branding: a borderless two-line `>_ pi (vX)` header, a solid-surface composer with a two-column `› ` gutter (light-red `!` shell mode with `Shell mode` footer badge, gold prompt on `max` thinking level), and a two-space-indented softened Catppuccin status line showing model, thinking level, working directory, bare Git branch name, and `Context N% left`.

- Thinking renders inline in its original message position prefixed with `• ` in native dim-italic Markdown (no blockquote rails, preserving green Markdown blockquotes). Toggling with `Ctrl+T` hides thinking to zero lines, and clicks in mouse-enabled fullscreen mode still collapse individual thinking blocks.
- Consecutive Read calls group under `• Exploring / Explored`, collapsing simple reads into a merged `  └ Read a.ts, b.ts` file list and expanding to numbered lines; `grep`, `find`, and `ls` render under `• Explored` with `Search`/`List`. Bash renders as `• Running / Ran / Exited (status N)` with syntax-highlighted commands, showing the last three dim output lines plus `… +N earlier lines` (or `(no output)`) when collapsed and the full wrapped command (`  │ `) and captured output when expanded, with saved output paths or save errors below truncated captures; PowerShell renders as `• Running / Ran / Failed` with tail-three collapsed output and full wrapped expanded output.
- Edit and Write render `• Edited / Added <path> (+A -R)` headers with flush-sign, full-width wrapped diffs capped to three visual rows when collapsed, and bold magenta `✘ Failed to apply patch` headings on failure.
- During a task, a column-0 shimmering `• Working (0s • esc to interrupt)` indicator appears above the editor while the status line reserves a 12-column live receive-rate slot on the right. See [Working and rate notes](docs/codex-working-rate.md) for calculation details.
- Direct MCP tools (`mcp__<server>__<tool>`) render under `• Calling / Called / Failed / Interrupted / Timed out <server>/<tool>` with 5-visual-line collapsed previews, redacted credentials, and formatted JSON when expanded; MCP resource tools (`list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`) and `tool_search` group under `• Exploring / Explored` with structured summaries.
- codemode renders nested call trees in the active theme skin (covering nested `read`/`bash`/`edit`/`write`/`grep`/`find`/`ls`/`powershell`, MCP calls, `models.*` costs, and Pi HTML export). `/inspect` has Calls, syntax-highlighted Script, and Output tabs for child results and parent script output. After a restart, only host-persisted information can be restored; missing details are marked explicitly.

Both assistant replies and user messages retain native top-level Markdown layout without an outer list wrapper. Display transformations do not change stored messages or model context. `/copy` copies the reply body; terminal selection copies the rendered native layout and line breaks.

Messages and self-rendered tools (Read, Bash, Edit, Write, and codemode) all follow Pi's `Output padding` setting (default `1`) for aligned horizontal margins; set `Output padding` to `0` in `/settings` to render flush with the terminal edges. The theme controls terminal cell colors. Configure fonts, window transparency, and blur in your terminal.

The default Read and Bash tools read Pi's global settings and trusted project `.pi/settings.json`, preserving `shellCommandPrefix`, `shellPath`, and `images.autoResize`. If a settings file is invalid or unreadable, these tools refuse execution and report the problem. After fixing the file, use `/reload` or restart Pi. For SDK configuration and custom executors, see the [codex-ui entry point](extensions/codex-ui/src/index.ts).

## Upgrading

If you previously installed the repository root with `pi install "$PWD"`, run `pi remove "$PWD"` from that same checkout. Build and install your preferred plugin from the table above and restart Pi. To keep the Claude layout, choose `claude-code-ui`.

Rebuild and restart Pi when upgrading from the multi-extension package. If you previously added `"-builtin:mcp"` to the `extensions` setting, remove that entry to enable Pi’s built-in MCP. Use the previous version for sessions that require a retired extension.

## Development

Run `pnpm run check` to build, type-check, run offline tests, load the extension in Pi, and verify the package manifest. See the [testing guide](docs/testing.md) for terminal acceptance and commit hooks.

## License

[MIT](LICENSE).
