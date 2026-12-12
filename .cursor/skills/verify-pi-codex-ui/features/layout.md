# Composer, footer and theme

验证 codex-ui 的此组用户行为，以下每个 ID 都是独立验收项。

## Sub-features

- `ui-header` 启动首行缩进两列，显示蓝色 `>_`、粗体 `pi` 和暗色版本号 `(v1.10.0)`。次行缩进五列，以暗色显示当前目录，长路径从中间省略。
- `ui-composer` 空草稿显示 `› Ask Pi to do anything`，下方留白。夹具使用 codex-pi 时输入区底色为 `#333336`，覆盖整行及上下留白。输入使用主题的草稿前景色，最高思考等级使用金色提示符。
- `ui-status`：footer 首行以 ` · ` 分隔展示模型与思考等级、目录与 git 分支、context，中性状态行另起一行；运行时右侧速率占位，结束后归还宽度。
- `ui-theme` 验证 Pi 加载深色主题 codex-pi 并保存选择。草稿使用 `text`（`#e4e4e7`），普通回复段落使用终端默认前景，无语言标注的代码围栏使用 `mdCodeBlock`（`#cdd6f4`）。思考正文为灰色斜体（`#7a7a84`），回复引用为绿色斜体（`#8fd694`），引用竖线为 `#4d7052`。
- `ui-output-padding`：用户与回复消息、自绘 Read、Bash、Edit、Write 和 codemode 共用 Pi 的 `Output padding`。默认 `1` 时标题与消息正文从第二列开始，切到 `0` 时从第一列开始。工具正文保留各自的内部缩进，极窄时撤销额外边距。
- `ui-fullscreen-scrollbar` 全屏滚动条的轨道为 `#242427`，滑块为 `#6e6e76`。
- `ui-resize`：窄屏 resize 不破坏内容。
- `ui-user-markdown`：用户 Markdown 保留原语义。
- `ui-reply-markdown`：回复沿用原生 Markdown 顶层块排版且不改变模型原文。
- `ui-copy-fallback`：编辑器执行 `/copy` 时跳过没有非空正文且 `stopReason` 不是 `stop` 的 assistant turn，复制上一条可复制正文。遇到正常结束且无正文的 turn 时显示 `No agent messages to copy yet.`。
- `ui-working`：输入框上方的生产 Working 动画和计时按任务生命周期显示，等待期间保持，settled 后隐藏。
- `ui-receive-rate`：footer 首行右侧先显示已收到的估算量 `≈… tok`；获得跨至少 240 ms 的到达样本后显示按实际到达跨度估算的速率 `≈… t/s`。连续两秒无新内容或当前响应结束时恢复为 `-- t/s`；任务 settled 后隐藏该字段。见 [Working and lifecycle](working.md#sub-features)。

## How to get to it (user POV)

启动 TUI；/settings 选择 codex-pi；/new；/resume；/fork；/reload。

提交 prompt 后出现 Working 和速率；input 对话框等待、工具、retry、自动压缩及取消均通过实际宿主进入。

## Driving it with Pi PTY and host fixtures

运行前确认以下条件。

- 已完成 [Launch 与 Doctor](../SKILL.md)，没有其他运行占用验证锁。
- 普通 TUI 与 fullscreen 是不同入口。renderer 固定帧不能替代真实工具执行的文件副作用核验。

1. 运行 `pnpm exec node .cursor/skills/verify-pi-codex-ui/scripts/verify.mjs run codex-ui`。保存返回的 evidence 路径并核对退出码。
2. 需要交互补充时，在工具 PTY 中运行 `pnpm exec node .cursor/skills/verify-pi-codex-ui/scripts/verify.mjs tui codex-ui`，按上面的真实入口输入命令或按键。该会话使用离线 faux provider；仅支持配置和明示的 WRITE_PROOF 工具场景。需要特定模型响应、历史或网络的步骤按下方 Gotchas 报告前置条件，不把 faux 回复当该功能成功。
3. 按 [正式旅程](../scripts/README.md#run) 运行 `cli.py regular` 与 `cli.py fullscreen`。隔离配置从单独安装 Codex UI 启动并验证默认界面。驱动通过原生设置菜单在 light 与 codex-pi 配色间切换，逐列断言输入行背景及草稿前景，在 40/80/140 列和原生 fork/resume 后复验，并核对 footer 中的模型、目录与 context。检查消息边距、Markdown 正文、引用和流式思考的单元格样式。默认 `1`、切换 `0`、切回 `1`、两个设置下缩至两列及恢复宽度的观察项见 [CLI coverage](../scripts/README.md#cli-coverage)。Markdown 通过 bracketed paste 进入真正模型请求与 session，同时保存 TUI 渲染画面。
4. 按 [Working and lifecycle](working.md) 运行两种模式，在完整同步帧中检查项目符号与标签的亮度变化、12 列速率槽的边距，以及工具、取消和会话替换后的状态。
5. 按 [Pi compatibility 旅程](../scripts/README.md#pi-compatibility) 核对全屏滚动条、主题加载与 `/copy` 回退。`ui-composer` 的像素与拖选、`ui-reply-markdown` 的系统 `/copy` 仍须执行 [人工边界](../scripts/README.md#manual-boundaries)。未执行时明确写出这些 ID 的自动通过部分及整体 unverified。
6. 对照以下已有定向测试定位边界。它们是补充证据，不替代步骤 3、4 的动作、画面和副作用。

```bash
pnpm test extensions/codex-ui/__tests__/components.test.ts extensions/codex-ui/__tests__/layout.test.ts extensions/codex-ui/__tests__/theme.test.ts extensions/codex-ui/__tests__/user-markdown.test.ts extensions/codex-ui/__tests__/reply-markdown.test.ts
```

证据必须同时写明本次运行实际覆盖哪些 ID，以及剩余 ID 的状态。

## Gotchas

PTY 在启动时断言标题和目录的列位置、颜色、占位文字及输入区留白。终端拖选和物理像素的检查步骤见[人工边界](../scripts/README.md#manual-boundaries)。

验收依据为 [layout.test.ts](../../../../extensions/codex-ui/__tests__/layout.test.ts)、[theme.test.ts](../../../../extensions/codex-ui/__tests__/theme.test.ts)、[user-markdown.test.ts](../../../../extensions/codex-ui/__tests__/user-markdown.test.ts)、[reply-markdown.test.ts](../../../../extensions/codex-ui/__tests__/reply-markdown.test.ts) 和 [仓库说明](../../../../README.md)。失败后先按 [driver 清理说明](../scripts/README.md#evidence-and-cleanup) 检查对应证据和进程，再启动下一次；证据不随 scratch 删除。
