# Composition and Lifecycle

## Sub-features

独立安装不需要主题。三个主题先装或后装都要保留原前缀、编辑器、复制和打开功能。重载、会话或屏幕变化不得沿用过期链接。

## How to get to it (user POV)

按不同顺序安装，重复同一段[点击和复制](click-and-copy.md)与[键盘选择](picker.md)。用 `/settings` 变更主题及 TUI 模式。先引用缺失文件，再让助手写入同一路径。重载、切换和恢复会话后再次打开。

## Driving it with the PTY

按[驱动说明](../SKILL.md#drive)用两种模式运行以下组合。

| Setup | Cases |
| --- | --- |
| Stock | `stock`、`duplicate` |
| Codex UI | `codex-theme-first`、`codex-opener-first` |
| Claude Code UI | `claude-theme-first`、`claude-opener-first` |
| Antigravity UI | `antigravity-theme-first`、`antigravity-opener-first` |

`theme-first` 先装主题，`opener-first` 先装 File Opener。逐一核对安装路径、当前主题、唯一命令、主题前缀和未加载插件时的对照帧。`duplicate` 额外安装第二份实体包，只出现一次重复警告。

`lifecycle` 实际写入文件，运行 `/reload`，在全屏点击后立刻 `/new`。新会话没有旧回复，`/resume` 恢复后可打开。退出并用 `--continue` 重启，检查 `/tree`、`/fork` 后的选择器和启动目标。`switching` 在设置中切到 light，再来回切换 TUI 模式，核对状态、重绘后的 URI 与全屏点击。

## Gotchas

Pi 可能用 DEC 1049 恢复普通屏已有内容，未必重发相同文本。结合屏幕单元格和原始 ANSI 判断。`history` 恢复九条助手消息，核对启动期 `CSI 3J` 次数不超过两次，排查逐消息清屏。更大历史量另记清屏次数与恢复条数。多个无主题插件组合按[功能索引](README.md)补查；只有宿主加载结果时不宣称交互通过。
