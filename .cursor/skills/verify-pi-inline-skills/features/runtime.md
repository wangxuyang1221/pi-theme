# Runtime injection

提交含 `$skill` 的消息时，模型收到按首次出现顺序去重的 Skill 正文块，用户消息原文保持不变。激活快照写入会话（`inline-skills/activation` 自定义条目），因此恢复或分叉会话时即使 `SKILL.md` 已被删除，模型上下文仍包含当时的正文。

## Sub-features

| Feature ID | Required observations |
| --- | --- |
| `inline-runtime` | faux provider 记录的最后一条用户消息逐字等于 `<skill name="N" location="<abs SKILL.md>">\nReferences are relative to <dirname>.\n\n<body>\n</skill>\n\n` 按出现顺序拼接后再接原文。覆盖：空闲提交 `先用$log-analyzer分析，再用$report-gen总结`；`$log-analyzer 然后 $report-gen 再 $log-analyzer` 每个只注入一次；`/skill:report-gen 然后 $log-analyzer 和 $report-gen` 中每个 Skill 恰好出现一次；`$release-check`（`disable-model-invocation: true`）照常注入；流式输出期间 Enter 排队的 steer 与 Alt+Enter 排队的 follow-up 各自带上自己的块；删除 `temp-guide/SKILL.md` 后 `--continue` 恢复和 `--fork` 分叉，下一次请求仍包含该块。 |

## How to get to it (user POV)

在输入框写下一个或多个 `$skill` 并提交，或在模型输出时继续输入并按 Enter（steer）或 Alt+Enter（follow-up）。之后可退出 Pi，用 `pi --continue` 恢复或 `pi --fork <session>` 分叉。

## Driving it with PTY

`stock` case 在提交后读取 `events.jsonl` 中 `request` 事件（`test-support/terminal/model-provider.ts` 记录的完整模型上下文），用 `expected_injection()` 构造期望的完整字符串做逐字比较；会话 JSONL 从隔离的 `sessions/` 目录读取。排队场景先写入长回复计划制造真实流，看到流式文本后再排队，随后把计划切回短回复。

## Gotchas

- 原生 `/skill:` 展开由 Pi 完成，inline-skills 只追加未被原生块覆盖的 Skill；该场景只断言每个 Skill 出现一次，不断言两类块的先后。
- 恢复与分叉使用 CLI 的 `--continue`、`--fork <file>`，避免交互选择器默认项随版本变化。
- 删除 Skill 后目录仍在，菜单与着色不再识别该名字（目录已不含它），但历史注入来自会话快照。
