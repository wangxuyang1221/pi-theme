# Composer and autocomplete

用户在输入框任意位置输入 `$`（或全角 `＄`、中文输入法下的 `￥`）即可选择 Skill，并在同一条消息里组合多个 Skill。原版 Pi 上由 `StockInlineSkillsEditor` 着色；安装主题插件时由主题编辑器通过共享桥接着色（见 [Theme bridge and duplicates](theme-bridge.md)）。

## Sub-features

| Feature ID | Required observations |
| --- | --- |
| `inline-autocomplete` | 在 `alpha␣␣omega` 两个空格之间输入 `$rep` 弹出 `$report-gen` 菜单，Enter 原地插入为 `alpha $report-gen omega`，faux provider 的请求数不变（未提交）。`＄lo`、`￥lo` 弹出同一菜单，接受后草稿为 ASCII `$log-analyzer`。`disable-model-invocation: true` 的 `$release-check` 在菜单描述中带 `manual` 标记。 |
| `inline-composer` | 原版 Pi 草稿中的 `$log-analyzer` 使用主题 `mdCode` 前景色（与展开卡片中的 `$log-analyzer` 同色），其余草稿文字不变色。编辑器下方显示 `skills: report-gen, log-analyzer`，顺序与草稿出现顺序一致；手动 Skill 显示为 `release-check (manual)`。 |
| `inline-cjk` | 逐字输入 `先用$lo` 直接弹出菜单；完整输入 `先用$log-analyzer`（唯一精确匹配）不弹出；Backspace 成 `先用$log-analyze` 重新弹出；Esc 关闭后再 Backspace 不会重新弹出。 |
| `inline-false-positive` | 草稿 `echo $PATH costs $100`、`https://x.com/中$log-analyzer`、`` `$log-analyzer` ``、`\$log-analyzer`、`!echo $log-analyzer` 及粘贴的 fenced code block 均无 bar、无着色、无菜单。把这些写法合成一条消息提交后，会话中不新增激活记录，模型收到的用户消息不含 `<skill`。 |

## Native files and rapid acceptance

`stock` 用 `@tiny-au` 选中 `$tiny-audit` 文件。Tab 后草稿恰为 `./$tiny-audit`，没有请求。Enter 提交后检查会话原文、零激活及零技能正文。接着手输 `$tiny-audit and $tiny-audit`，核对一次激活和一次正文。与速度档位组合时另跑 [Fast Mode 联合旅程](../../verify-pi-fast-mode/features/README.md#combined-extensions)。

词中补全时，光标位于 `alpha $rep-old next` 的 `p` 后。等待 `→ $report-gen`，同一次 PTY 写入发送 `o` 和 Tab。草稿须为 `alpha $report-gen next`，保留后文、只含一个 `$`，不产生请求。

## How to get to it (user POV)

安装 `extensions/inline-skills` 后启动 Pi，把 Skill 放在 `<agent-dir>/skills/<name>/SKILL.md`。在输入框任意位置输入 `$` 加 Skill 名前缀，用 Enter 或 Tab 接受补全，再继续书写或提交。

## Driving it with PTY

```bash
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-inline-skills/scripts/verify.py --case stock --mode regular
```

`stock` case 用真实按键驱动：`LEFT` 移动光标、逐字发送 CJK 文本以触发每次按键的自动补全、`ESC` 关闭菜单、bracketed paste 输入多行 fenced block。颜色断言读取 pyte 单元格的 `fg`/`bg`，CJK 宽字符通过 `line_text_cols` 映射到真实列。

## Gotchas

- 原版菜单以 `[user]` 作用域标签识别，[Antigravity 菜单](theme-bridge.md#antigravity)以 `1 / N` 等页脚识别。判定“未弹出”前至少 settle 0.6–1 秒，因为补全建议是异步计算的。
- `￥` 只触发补全。用 Tab 接受 `￥lo` 后检查 ASCII `$log-analyzer`，直接键入完整名称时用 `$log-analyzer` 和 `＄log-analyzer` 核对一格与两格的符号占位。
- 提交前若仍有菜单，驱动先按 Esc 再按 Enter，避免 Enter 被菜单吞掉；`doubleEscapeAction` 设为 `none`，防止空草稿双击 Esc 打开会话树。
- 原版 `dark` 主题的 `mdCode` 是 `okhsl` 计算色，驱动从展开卡片中采样同一 token 的颜色作为基准，而不是硬编码十六进制。
