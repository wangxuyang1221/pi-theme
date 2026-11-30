# Thinking and terminal activity

验证 codex-ui 的此组用户行为，以下每个 ID 都是独立验收项。

## Sub-features

- `ui-thinking-stream` 思考正文以 `•` 开头，以灰色斜体呈现原生 Markdown 段落。代码围栏保留语法高亮及内部空行。
- `ui-thinking-collapse` 流式输出时按 Ctrl+T 隐藏思考，回复完成后保留选择。全屏点击可见思考正文只收起当前块，全局设置保持可见。此时按 Ctrl+T 先切换为全局隐藏，再按一次恢复正文。收起后回复正文仍可见。
- `ui-thinking-resume`：恢复仍采用相同思考规则。
- `ui-title`：窗口标题展示运行动画。
- `ui-title-stop`：settled 或取消后标题静止。

## How to get to it (user POV)

Ctrl+T；思考流式消息；取消/重试/压缩；终端标题。

输入框上方的 Working 和 footer 速率属于 [layout](layout.md) 的 `ui-working`、`ui-receive-rate`，使用 [生产 Working 旅程](working.md)。标题保留独立调度；idle 手动 `/compact` 会启动标题，但不会单独启动 Working。

## Driving it with Pi PTY and host fixtures

运行前确认以下条件。

- 已完成 [Launch 与 Doctor](../SKILL.md)，没有其他运行占用验证锁。
- 普通 TUI 与 fullscreen 是不同入口。renderer 固定帧不能替代真实工具执行的文件副作用核验。

1. 运行 `pnpm exec node .cursor/skills/verify-pi-codex-ui/scripts/verify.mjs run thinking`。保存返回的 evidence 路径并核对退出码。
2. 需要交互补充时，在工具 PTY 中运行 `pnpm exec node .cursor/skills/verify-pi-codex-ui/scripts/verify.mjs tui codex-ui`，按上面的真实入口输入命令或按键。该会话使用离线 faux provider；仅支持配置和明示的 WRITE_PROOF 工具场景。需要特定模型响应、历史或网络的步骤按下方 Gotchas 报告前置条件，不把 faux 回复当该功能成功。
3. 运行[正式旅程](../scripts/README.md#run)中的两个 CLI 模式。对照 `streaming reasoning`、`settled reasoning` 与 `reopened reasoning`，检查首段项目符号、段间距、围栏内的空行与关键字颜色。全屏另检查鼠标折叠及键盘恢复。
4. 对照以下已有定向测试定位边界。它们是补充证据，不替代步骤 3 的动作、画面和副作用。

```bash
pnpm test extensions/codex-ui/__tests__/reasoning.test.ts extensions/codex-ui/__tests__/reasoning-inline.test.ts extensions/codex-ui/__tests__/terminal-title.test.ts
```

证据必须同时写明本次运行实际覆盖哪些 ID，以及剩余 ID 的状态。

## Gotchas

provider 返回思考为固定 fixture。缓存复用通过 [宿主组件回归](../scripts/thinking-cache.test.mjs) 验证。用实际 `AssistantMessageComponent` 追加思考正文时只重绘增长中的块，缩放时已结束的围栏继续复用高亮。运行命令见 [Helpers](../SKILL.md#helpers)。80ms 的标题计时精度由定时器测试核对。

正式 CLI 冷重开前先展开思考，因此没有证明保持隐藏状态退出后仍隐藏；该分支需另行留证。OSC 断言覆盖流式、settled 和取消；它的 `/compact` 断言检查 Thinking 保留及开关，不证明压缩期间标题动画。Working 旅程的 retry/自动压缩动画断言也不等于标题已测。需要宣称这些标题分支 live 通过时，须在对应事件区间另读原始 OSC 帧，记录动画及结束后静止。

验收依据为 [reasoning.test.ts](../../../../extensions/codex-ui/__tests__/reasoning.test.ts)、[reasoning-inline.test.ts](../../../../extensions/codex-ui/__tests__/reasoning-inline.test.ts)、[terminal-title.test.ts](../../../../extensions/codex-ui/__tests__/terminal-title.test.ts) 和 [仓库说明](../../../../README.md)。失败后先按 [driver 清理说明](../scripts/README.md#evidence-and-cleanup) 检查对应证据和进程，再启动下一次；证据不随 scratch 删除。
