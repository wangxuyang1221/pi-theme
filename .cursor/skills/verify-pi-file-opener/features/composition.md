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

## Host version and mounting

升级宿主时用 `--mode both --case stock --case stream --case switching --keep-evidence` 核对实际挂载。即使回复链接挂载失败，`/open` 仍可用。在 `stock` 中检查助手正文里的 `src/main.ts`，普通屏应发出对应的 Cursor URI，全屏应使用不含路径的临时链接。按[点击旅程](click-and-copy.md)核对启动目标与次数，再用 `switching` 验证切换模式和重载配置后旧点击失效。

运行 `pnpm test extensions/file-opener/__tests__/markdown-contract.test.ts` 复核[版本保护](../../../../extensions/file-opener/__tests__/markdown-contract.test.ts)。锁定版本应能挂载，释放后恢复原方法。旧版、未经核验的补丁版和预发布版应返回 `unsupported`，错误详情包含实际版本和期望版本，且聊天容器的 `addChild` 保持不变。该测试使用模拟容器，真实宿主上的链接与选择行为仍需 PTY 取证。

## Gotchas

按 DEC 1049 的进入和退出序列区分活动全屏与恢复后的普通屏。普通屏可能沿用已有内容，也可能重新发出常规 URI，需结合屏幕单元格和原始 ANSI 判断。`history` 恢复九条助手消息，核对启动期 `CSI 3J` 次数不超过两次，排查逐消息清屏。更大历史量另记清屏次数与恢复条数。多个无主题插件组合按[功能索引](README.md)补查；只有宿主加载结果时不宣称交互通过。
