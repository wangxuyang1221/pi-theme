# Theme bridge and duplicates

inline-skills 与 `codex-ui`、`claude-code-ui` 组合时不覆盖主题编辑器，而是通过共享桥接让主题编辑器着色、显示主题风格的 bar 与卡片；两种加载顺序（主题在前、inline-skills 在前）结果一致。重复安装两份 inline-skills 时只有一份生效，并只提示一次。

## Sub-features

| Feature ID | Required observations |
| --- | --- |
| `inline-theme-bridge` | 每个组合都把两个包 `pnpm pack` 后用 `pi install` 按指定顺序安装，`settings.json` 的 `packages` 顺序与之相符，且只发现该主题。输入 `主题 $lo` 弹出菜单，Enter 插入且不提交，草稿行仍以主题提示符开头（Codex `›`、Claude `❯`）。草稿提及使用主题 `mdCode`（Codex `#63a8f8`、Claude `#f2a885`）。bar 为 `◆ will load  log-analyzer · report-gen`（Codex）或 `⎿ will load  log-analyzer, report-gen`（Claude）。`style chip` 时提及背景为主题 `selectedBg`，其后单元格恢复为提及前的输入框表面背景。逐字 `先用$lo` 弹出菜单。提交后 Codex 卡片为 `• Loaded 2 skills  log-analyzer · report-gen  (ctrl+o to expand)`，Claude 卡片为 `⏺ Skill(log-analyzer, report-gen)` 加 `⎿  Loaded 2 skills · N B  (ctrl+o to expand)`，均位于用户气泡上方；Ctrl+O 展开为 `└ $log-analyzer`（Codex）或 `⎿  $log-analyzer`（Claude）。转录中的提及使用主题 `mdCode`，粗体正常。 |
| `inline-duplicate` | 已安装一份并用 `-e` 加载第二份解包副本：`/inline-skills` 只注册一次，屏幕上只有一条 `Duplicate inline-skills extension detected` 警告，菜单中 `$log-analyzer` 只出现一次，只有一条 bar，模型只收到一个 `log-analyzer` 块，会话只有一条激活记录。 |
| `inline-lifecycle` | 单独安装时不提供主题，`themes` 事件中没有外部主题。 |

## How to get to it (user POV)

```bash
pi install "$PWD/extensions/codex-ui"      # or claude-code-ui
pi install "$PWD/extensions/inline-skills"
```

调换两条命令的顺序即可得到另一种加载顺序。重启 Pi 后在主题输入框中使用 `$skill`。

## Driving it with PTY

```bash
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-inline-skills/scripts/verify.py \
  --case codex-theme-first --case codex-inline-first --case claude-theme-first --case claude-inline-first --case duplicate
```

主题颜色从包内 `themes/*.json` 解析（`colors` → `vars`），并与需求中的十六进制值交叉核对。

## Gotchas

- Claude 主题的 bar 前缀 `⎿` 同时出现在卡片明细行；bar 断言匹配完整的 `⎿ will load` 文本。
- 重复安装的警告由第二份实例在 `session_start` 发出，`/reload` 会重新实例化扩展，因此“只提示一次”按单次进程启动核对。
