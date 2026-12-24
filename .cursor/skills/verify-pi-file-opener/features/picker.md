# Keyboard Picker

## Sub-features

只列当前分支最近一条含非空文本的助手消息。按真实文件与位置去重，有位置时折叠同文件裸项。选择器操作不发送模型请求或写入对话。

## How to get to it (user POV)

进入新会话先运行 `/open`，再让助手连续列出不同文件。执行 `/open` 查看编号、路径、位置和编辑器。用方向键移动，Esc 取消，重新进入后用 Enter 确认。

## Driving it with the PTY

按[驱动说明](../SKILL.md#drive)选 `--case picker --case references --case history --case stock --case stream --case editors`。

- 按[行内路径旅程](references.md)让完整文件与两个拆分文件同时存在。`picker` 和 `references` 分别只应列出 `01  docs/notes.md draft.md  ·  system` 和 `01  docs/notes.md draft.md  ·  cursor`。按 Enter 只提交一次完整路径，不能另开 `docs/notes.md` 或 `draft.md`。保存的 Markdown、对话消息和模型请求保持不变。
- 空历史和最新正文没有引用时应分别显示不同提示，不得回退旧回复。`picker` 使用符号链接和相对路径别名检查合并。菜单打开后替换同名文件或删除第二项，确认时须提示失败、零启动。重新打开后删除项消失。
- `stock` 同时验证序号、首项焦点、Esc、向下两项后 Enter 的精确目标、保存的助手原文和下一次请求的原文。对比操作前后所有请求与会话消息。
- `history` 让助手在最后一轮用两个文本块列出十五个文件。重启后向下移动十四次，选中第十五项，确认只打开该文件。
- `stream` 合并两种 42 行写法，同时保留第 8 列、范围和 99 行。`editors` 核对键盘与点击的选择规则。

## Gotchas

菜单文字正确仍可能启动错误项。对照同一动作前后的 `launches.jsonl`，核对程序、参数和次数。补查工具消息穿插和打开菜单期间的分支切换，结合[会话测试](../../../../extensions/file-opener/__tests__/picker-and-lifecycle.test.ts)。
