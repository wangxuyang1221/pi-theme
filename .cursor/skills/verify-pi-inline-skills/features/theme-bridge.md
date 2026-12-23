# Theme bridge and duplicates

inline-skills 通过共享桥接让 `codex-ui`、`claude-code-ui` 与 `antigravity-ui` 各自的编辑器着色并显示主题风格的技能栏与卡片。两种加载顺序（主题在前、inline-skills 在前）应呈现相同结果。重复安装两份 inline-skills 时只有一份生效，并只提示一次。

## Sub-features

每种组合都把两个包分别用 `pnpm pack` 打包，再解包并按指定顺序执行 `pi install`。核对 `settings.json` 的 `packages` 顺序以及 `themes` 事件中唯一的外部主题。两种加载顺序都要实测中文紧邻触发、Enter 插入、模型注入、会话原文和转录。

| Feature ID | Required observations |
| --- | --- |
| `inline-theme-bridge` | Codex 和 Claude 中输入 `主题 $lo` 弹出菜单，Enter 插入且不提交，草稿行仍以主题提示符开头（Codex `›`、Claude `❯`）。草稿提及使用主题 `mdCode`（Codex `#63a8f8`、Claude `#f2a885`）。bar 为 `◆ will load  log-analyzer · report-gen`（Codex）或 `⎿ will load  log-analyzer, report-gen`（Claude）。`style chip` 时提及背景为主题 `selectedBg`，其后单元格恢复为提及前的输入框表面背景。逐字 `先用$lo` 弹出菜单。提交后 Codex 卡片为 `• Loaded 2 skills  log-analyzer · report-gen  (ctrl+o to expand)`，Claude 卡片为 `⏺ Skill(log-analyzer, report-gen)` 加 `⎿  Loaded 2 skills · N B  (ctrl+o to expand)`，均位于用户气泡上方。Ctrl+O 展开为 `└ $log-analyzer`（Codex）或 `⎿  $log-analyzer`（Claude）。转录中的提及使用主题 `mdCode`，粗体正常。 |
| `inline-theme-bridge` | Antigravity 只发现 `antigravity-pi` 外部主题，保留 `>` 提示符。菜单、提及、技能栏与历史消息按下节逐项核对。 |
| `inline-duplicate` | 已安装一份并用 `-e` 加载第二份解包副本：`/inline-skills` 只注册一次，屏幕上只有一条 `Duplicate inline-skills extension detected` 警告，菜单中 `$log-analyzer` 只出现一次，只有一条 bar，模型只收到一个 `log-analyzer` 块，会话只有一条激活记录。 |
| `inline-lifecycle` | 单独安装时不提供主题，`themes` 事件中没有外部主题。 |

## Antigravity

分别运行 `antigravity-theme-first` 和 `antigravity-inline-first` 的普通与全屏模式。以下列号从 0 开始。检查 [Antigravity 独立主题](../../verify-pi-antigravity-ui/features/terminal.md)时，另用独立安装核对提示符、原生菜单与历史消息。

### Prism Thread

选中菜单项与折叠、展开卡片的技能名都用正体，分隔符为 `#66738a`。普通名称下划线从 `#78c4fa` 经 `#4285f4`、`#7c74e4` 过渡到 `#b28ee8`，手动技能从 `#eac658` 经 `#f2922e` 过渡到 `#ec6854`。逐列核对渐变，包含连字符与截断名称末尾的 `…`。

| Feature ID | Required observations |
| --- | --- |
| `inline-autocomplete`、`inline-cjk` | 输入 `$lo`、`＄lo`、`￥lo` 或逐字输入 `先用$lo`。第 1 列蓝色 `▎` 与 `>` 对齐，第 3 列起显示 `log-analyzer`，接描述和右对齐的 `user`。选中名称为 `#f5f7fa`，描述为 `#cad3de`。Enter 或 Tab 插入 ASCII `$log-analyzer`，Esc 只关菜单。`/cop` 和 `@pick-p` 仍显示宿主 `→` 菜单。 |
| `inline-autocomplete` | 已插入 `log-analyzer` 后再输入 `$`，四行依次标为 `project`、`manual`、`user`、`in use`。按 ↓ 选中 `release-check`，未选中名称、描述和标签依次为 `#8a95a5`、`#6e7a8a`、`#4f5a6b`。全屏下点击页脚保持选中项，在页脚向下滚一格选中 `report-gen`，再点第二行应插入 `release-check`，全程无模型请求。 |
| `inline-autocomplete` | ≥60 列显示 `   2 / 4     ↑↓ move   tab insert   esc close`，40–59 列只保留后两个提示，39 列只保留计数。标签区最多 8 列，54 列起出现，右侧留两格。39、40 列选中名称完整呈现 `release-che…`，描述仍独立对齐，截断处没有控制序列残片。 |
| `inline-transcript` | 消息正上方显示 ` • Loaded 2 skills  log-analyzer · report-gen  (ctrl+o to expand)`，名称为 `#dbe6f8`。Ctrl+O 展开后末行用 `   └ `，其余用 `   ├ `。名称从第 5 列起，六格量表、至少 8 列的状态和中间省略的路径分别对齐。每个技能只占一行，再按 Ctrl+O 折叠。单技能卡片使用 `1 skill`。 |
| `inline-runtime`、`inline-transcript` | 提交 `$release-check $log-analyzer`，核对两个正文块与原文，量表分别填满 6 格暖色和 5 格冷色，空格为 `#2c333e`。另在 Pi 发现技能后清空 `log-analyzer` 正文、把 `temp-guide` 扩至 129 KiB、删除 `report-gen` 文件。连同手动技能一起提交，按激活快照核对 `0 B`、`63 B`、`⚠ 129.0 KB`、`✕ unreadable` 分别填 0、1、6、0 格。 |

### Composer and Razor Strip

| Feature ID | Required observations |
| --- | --- |
| `inline-composer`、`inline-config` | 查询时符号用 `dim`，查询名用 `muted` 斜体和 `#5e6a7a` 下划线。已识别的 `$`、`＄` 分别占一格、两格透明空白，Ctrl+A 显露原符号。名称为 `#c8dcf8` 斜体，连字符为 `#606c7c`，下划线为 `#5e6a7a`。`style chip` 用 `selectedBg`（`#26354d`）覆盖符号和名称，随后恢复默认背景。`style none` 保留字面 `$` 和普通文字样式。 |
| `inline-composer` | 输入框下方只有一行 `   ·  will load   log-analyzer  ·  report-gen`，无下划线，手动技能以 `#7a6a4e` 显示 `release-check (manual)`。48 列保留名称，24–47 列显示数量与单复数，24 列截为 `   ·  will load   2 ski…`，23 列隐藏。 |
| `inline-runtime`、`inline-transcript` | 提交 `先用$log-analyzer分析，再用$report-gen总结`，核对按顺序注入的两个完整正文块和会话原文。Razor Strip 显示 `▎ > 先用log-analyzer分析，再用report-gen总结`。斜体名称、连字符、下划线分别为 `#d0e2fb`、`#6e7c90`、`#768498`，后续正文恢复 `userMessageText`。另发 `只用 $log-analyzer 检查 **加粗**`，末尾“加粗”呈粗体。两行均逐格核对从左轨到正文最右列的 `#232934` 底色。 |

### Color modes

- 256 色进程核对索引色、普通下划线开关及 `58;2` 缺失。另提交超长技能名，检查展开卡片在第 28 个名称单元格显示 `…`，量表与路径保持完整。
- `NO_COLOR=1` 进程核对菜单、技能栏、卡片文字与列位置。每行可见内容应在原始 PTY 中连续出现，单元格保持默认样式。量表用 `━` 表示填充、`─` 表示空格。草稿与历史消息保留字面符号，宿主仍可反显光标和渲染 Markdown。

## How to get to it (user POV)

```bash
pi install "$PWD/extensions/codex-ui"      # or claude-code-ui / antigravity-ui
pi install "$PWD/extensions/inline-skills"
```

调换两条命令的顺序即可得到另一种加载顺序。重启 Pi 后在主题输入框中使用 `$skill`。

## Driving it with PTY

```bash
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-inline-skills/scripts/verify.py \
  --case codex-theme-first --case codex-inline-first --case claude-theme-first --case claude-inline-first \
  --case antigravity-theme-first --case antigravity-inline-first --case duplicate
```

主题色从包内 `themes/*.json` 解析（`colors` → `vars`）。Antigravity 的技能名、技能栏和 Razor Strip 另按各自的十六进制色值核对。

## Gotchas

- Pi 默认在正文左右各留一列边距。140 列终端中，第 1 至 138 列都应有条带底色。可在 `journey.json` 的 `after multi-skill CJK prompt` 和 `after bold prompt` 中复查 `styleRuns`。
- `pyte==0.8.2` 会把下划线颜色序列中的 RGB 分量误读为独立样式。Antigravity 驱动分别处理 `SGR 58;2;r;g;b` 和 `SGR 59`，并在 `underlines` 保存逐列颜色。复查 `manual selected`、`menu at 39`、`truecolor warm and cool expanded` 和 `NO_COLOR mixed card expanded` 时，同时查看所在进程的 ANSI 文件。
- 宿主的技能命令提供固定作用域。空标签回退 `skill` 和超长自定义标签由 [Antigravity 渲染契约测试](../../../../extensions/antigravity-ui/__tests__/antigravity-ui.test.ts)覆盖。
- Claude 主题的 bar 前缀 `⎿` 同时出现在卡片明细行；bar 断言匹配完整的 `⎿ will load` 文本。
- 重复安装的警告由第二份实例在 `session_start` 发出，`/reload` 会重新实例化扩展，因此“只提示一次”按单次进程启动核对。
