# Click and Copy

## Sub-features

自动路径保持原文字形、换行和颜色，Markdown 标签保持原生样式。只有有效单击可以启动程序。双击、拖选、复制、滚动和点邻格都不启动。

## How to get to it (user POV)

在普通屏用支持 OSC 8 的终端按平台点击链接；全屏直接点按。点击同一行 ALPHA 和 BETA 两个指向相同文件不同位置的标签，再分别拖选、双击 ALPHA，输入 `/copy` 复制原回复。

## Driving it with the PTY

按[驱动说明](../SKILL.md#drive)选 `--case stock --case urls --case wrap --case stream --case nocolor --case disabled`。

- `stock` 先在同一主题禁用插件跑一次，再恢复安装。对比正文单元格的文字、颜色、下划线和换行，复查 `journey.json` 的 `links`。普通屏需发精确 URI，全屏需发不含文件名的临时链接。实点 ALPHA、BETA 依次收到 42 和 99 行；WEB 完整透传。邻格、滚轮、拖选和双击后等过 501 ms，启动记录不增长。两次选区 OSC 52 解码都是 ALPHA，`/copy` 则逐字等于含 Markdown 的原文。
- `urls` 打开 `markdown.showLinkUrls` 后重复对照。非空 `NO_COLOR` 和 `PI_HYPERLINKS=0` 分别由 `nocolor` 与 `disabled` 检查，仍可用键盘打开。
- `wrap` 从 140 列缩到 48 列，把带链接的单元格按行拼回路径和行列。所有片段应共用一个目标，点按首尾都应命中同一文件位置。
- `stream` 检查未结束的回复和完成帧。部分输出必须没有本地链接；完成后检查 `:42`、`:42:8`、`#L42`、`:42-56` 和 `:99`。Cursor 对范围降到首行，目录标签不产生目标。结合[安全旅程](boundaries.md)检查整个拒绝样本的原始输出。

## Gotchas

OSC 8 的空 URL 是闭合或行尾重置。检查非空目标、标签首尾、窄屏跨行及两侧邻格，勿只统计转义序列个数。PTY 不会接管普通屏终端的 Cmd/Ctrl 点击，发出的 URI 也不经过插件的点击时复验。实机手势、终端悬停或字体视觉表现须另行记录。
