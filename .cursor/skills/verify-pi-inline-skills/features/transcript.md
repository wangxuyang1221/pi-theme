# Transcript and card

提交后，转录区在用户消息正上方显示可折叠的激活卡片。原版 Pi、Codex 和 Claude 保留 `$skill` 的前缀，Antigravity 仅显示已解析的技能名。各主题的会话原文都保留 `$`，后续的 `**加粗**` 照常加粗。

## Sub-features

| Feature ID | Required observations |
| --- | --- |
| `inline-transcript` | 原版 Pi：卡片行 `[skills] log-analyzer, report-gen (ctrl+o to expand)` 位于用户气泡上方 1–3 行内；Ctrl+O 展开后列出 `$log-analyzer`、`$report-gen` 及各自 `SKILL.md` 绝对路径和字节数，再按 Ctrl+O 折叠。用户消息行完整显示 `先用$log-analyzer分析，再用$report-gen总结`，两个提及都使用 `mdCode` 颜色。`只用 $log-analyzer 检查 **加粗**` 显示为 `只用 $log-analyzer 检查 加粗` 且“加粗”单元格为粗体。会话中存储的用户消息文本与输入逐字相同。重启并 `--continue` 后卡片 `[skill] temp-guide` 仍在对应气泡上方，Ctrl+O 可展开。 |

## How to get to it (user POV)

提交带 `$skill` 的消息，查看转录区；按默认 `Ctrl+O`（Pi 的 `app.tools.expand`）展开或折叠卡片；退出后恢复会话再查看。

## Driving it with PTY

`stock` 与六个主题组合共用 `submit_multi_and_check_injection`。原版 Pi、Codex 与 Claude 通过 `card_above_bubble`、`check_multi_render` 和 `check_bold_message` 核对转录。Antigravity 通过 `antigravity_strip` 和 [check_card](../scripts/antigravity.py) 核对[条带与卡片](theme-bridge.md#antigravity)，并用同一条消息的激活快照、量表和状态检查空正文、超预算及文件不可读。

## Gotchas

- 原版 Pi 展开后的路径会按终端宽度折行，断言先去掉所有空白再查找绝对路径。Antigravity 的路径和字节数必须与技能名同处一行。
- 全屏模式下转录区在备用屏中滚动；需要定位卡片的消息总是最近提交的那条，恢复场景的 `temp-guide` 消息是退出前最后一条消息。
- 卡片提示必须只有一个空格（`ctrl+o to expand`）；双空格属于产品缺陷，不要放宽断言。
