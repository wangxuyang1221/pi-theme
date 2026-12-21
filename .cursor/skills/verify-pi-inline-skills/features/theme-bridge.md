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

两种顺序分别运行 `antigravity-theme-first` 和 `antigravity-inline-first`。以下列号从 0 开始。

| Feature ID | Required observations |
| --- | --- |
| `inline-autocomplete`、`inline-cjk` | 输入 `$lo`，Quiet Swiss 菜单的 `▸` 与 `>` 同在第 1 列，`log-analyzer` 从第 3 列开始，后接 `user · Analyze application logs for anomalies.`，页脚为 `1 of 1`。Enter 只插入技能。再输入 `$`，核对无括号的 `project`、`manual`、`user`、`active` 标签，按 ↓ 后计数变为 `2 of 4`。缩至 58 列时长描述以 `…` 收尾。逐字输入 `先用$lo` 也能打开菜单。 |
| `inline-composer`、`inline-config` | 草稿中已识别的 `$` 占一格透明空白，Ctrl+A 把光标移到首字符时显示原符号。名称为 `#c8dcf8` 斜体，连字符为 `#606c7c`，整段名称带下划线。`/inline-skills style chip` 以 `selectedBg`（`#26354d`）覆盖符号和名称，下一格恢复输入框底色。`style none` 保留普通文本样式和字面 `$`。输入框下方显示低对比度、无下划线的 `◦ will load  log-analyzer · report-gen`，手动技能显示 `release-check (manual)`。 |
| `inline-runtime`、`inline-transcript` | 提交 `先用$log-analyzer分析，再用$report-gen总结`。请求按顺序包含两个完整的 `<skill>` 块和原文，会话 JSONL 保留原文。Razor Strip 显示 `▎ > 先用log-analyzer分析，再用report-gen总结`，技能名为 `#d0e2fb` 斜体并带下划线。另发 `只用 $log-analyzer 检查 **加粗**`，末尾“加粗”呈粗体。两行均逐格核对从左轨到正文最右列的 `#232934` 背景，包含文字后的空白。 |
| `inline-transcript` | 双技能消息正上方显示 `• Loaded 2 skills  log-analyzer · report-gen  (ctrl+o to expand)`，名称样式与草稿一致。Ctrl+O 展开后，`└ log-analyzer` 与下一行的 `report-gen` 名称起点对齐，各自的路径和正文字节数在同一行，长路径可用 `…` 省略。再次按 Ctrl+O 折叠。 |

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
- `pyte==0.8.2` 会把下划线颜色序列中的 RGB 分量误读为独立样式。Antigravity 驱动仅跳过独立的 `SGR 58;2;r;g;b`，保留下划线开关、文字色、背景色与原始 PTY 字节。
- Claude 主题的 bar 前缀 `⎿` 同时出现在卡片明细行；bar 断言匹配完整的 `⎿ will load` 文本。
- 重复安装的警告由第二份实例在 `session_start` 发出，`/reload` 会重新实例化扩展，因此“只提示一次”按单次进程启动核对。
