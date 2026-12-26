# Thinking and terminal activity

## Sub-features

- `ui-thinking-stream` 思考正文以 `•` 开头，以灰色斜体呈现原生 Markdown 段落。代码围栏保留语法高亮及内部空行。
- `ui-thinking-collapse` 流式输出时按 Ctrl+T 隐藏思考，回复完成后保留选择。全屏点击可见思考正文只收起当前块，全局设置保持可见。此时按 Ctrl+T 先切换为全局隐藏，再按一次恢复正文。收起后回复正文仍可见。
- `ui-thinking-resume`：恢复仍采用相同思考规则。
- `ui-title`：窗口标题展示运行动画。
- `ui-title-stop`：settled 或取消后标题静止。

## How to get to it (user POV)

Ctrl+T；思考流式消息；取消/重试/压缩；终端标题。

输入框上方的 Working 和 footer 速率属于 [layout](layout.md) 的 `ui-working`、`ui-receive-rate`，使用 [生产 Working 旅程](working.md)。标题保留独立调度；idle 手动 `/compact` 会启动标题，但不会单独启动 Working。

## Drive

运行[正式旅程](../scripts/README.md#run)中的两个 CLI 模式。对照 `streaming reasoning`、`settled reasoning` 与 `reopened reasoning`，检查首段项目符号、段间距、围栏内的空行与关键字颜色。全屏另检查鼠标折叠及键盘恢复。

```bash
pnpm test extensions/codex-ui/__tests__/reasoning.test.ts extensions/codex-ui/__tests__/reasoning-inline.test.ts extensions/codex-ui/__tests__/terminal-title.test.ts
```

## Gotchas

provider 返回思考为固定 fixture。缓存复用通过 [宿主组件回归](../scripts/thinking-cache.test.mjs) 验证。用实际 `AssistantMessageComponent` 追加思考正文时只重绘增长中的块，缩放时已结束的围栏继续复用高亮。运行命令见 [Helpers](../SKILL.md#helpers)。80ms 的标题计时精度由定时器测试核对。

正式 CLI 冷重开前会展开思考。若要验证隐藏状态持久化，需保持隐藏退出后单独复查。OSC 断言覆盖流式、settled 和取消；它的 `/compact` 断言检查 Thinking 保留及开关，不证明压缩期间标题动画。Working 旅程的 retry/自动压缩动画断言也不等于标题已测。需要宣称这些标题分支 live 通过时，须在对应事件区间另读原始 OSC 帧，记录动画及结束后静止。
