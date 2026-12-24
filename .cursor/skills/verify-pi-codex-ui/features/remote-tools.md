# MCP, discovery and Codemode

使用各自独立安装的 Codex UI、Claude Code UI 和 Antigravity UI，在 Pi 1.11.0 中让模型调用 MCP 或 codemode。用 Ctrl+O 切换工具详情，用 `/inspect` 检查最近一次脚本，用 `/export` 保存 HTML 会话。

## Expected observations

| Surface | Codex UI | Claude Code UI | Antigravity UI |
| --- | --- | --- | --- |
| 直接 MCP | `• Calling proof/report` 随真实进度出现。成功、失败、超时后分别显示 `Called`、`Failed`、`Timed out`。输出以 `  └ ` 开头。 | `● proof/report(args) · Running` 随真实进度出现。结束后分别显示 `Completed`、`Failed`、`Timed out`。输出以 `  ⎿  ` 开头。 | `▸ Calling proof/report` 随进度出现。成功、失败和超时分别使用 `▸ Called`、`✕ Failed`、`⊘ Timed out`，输出带 `  │ ` 正文轨。 |
| 发现与资源 | `• Exploring` 结束后变为 `• Explored`。后续一行显示 `└ Search tools`、`└ List MCP resources`、`└ List MCP templates` 或 `└ Read`。 | `● ListMcpResources(...)`、`● ListMcpTemplates(...)`、`● ReadMcpResource(...)` 与 `● ToolSearch(...)` 各自显示状态，结果使用 `  ⎿  `。 | `▸ Listed resources`、`▸ Listed resource templates`、`▸ Read resource` 与 `▸ Searched tools`。 |
| Codemode | `• Codemode · Script completed`、`├` 和 `└` 组织调用。成功、失败和停止使用 `✓`、`✗` 和 `⊘`。 | `● Code Mode · Script completed` 下以 `⎿` 连接摘要，子调用使用 `●`，状态文字单独出现。 | `Script completed` 下使用 `  │ ` 正文轨，子调用用 `▸`、`✕`、`⊘` 标出成功、失败和取消。 |
| Inspector | 方角边框、`›` 选择符和输入框同色背景。 | 圆角边框、`❯` 选择符和 `toolPendingBg` 背景。 | 圆角边框、`▸` 选择符和 `toolPendingBg` 背景。 |

直接 MCP 的预览最多显示五个视觉行。例如长 JSON 折叠时只显示前五行和展开提示，展开后显示 Arguments、Output、语法着色和第七个字段。输入、结果与资源 URI 中的合成凭据在界面脱敏，MCP 服务照常收到原值。`NO_COLOR=1` 下核对 MCP JSON 与 Inspector Script 的前景及边框背景。

嵌套脚本执行 `grep`、`find`、`ls`、`powershell`、成功与失败的 MCP 调用和资源列表。`models.classify` 调用的子行显示夹具报告的 `$0.0018`。父脚本成功时仍显示子调用失败。Inspector 依次切换 Calls、带 JS 高亮的 Script 与 Output，后者显示父脚本返回值。选中嵌套 Edit 后，新增行保留 diff 背景，右侧空白和边框恢复弹窗背景。在活动分支导出时，HTML 的调用区与结果区各自显示正确内容，结果含一次脚本输出，展开预览没有冻结的运行状态。切走分支并再次导出后，`/inspect` 应显示当前分支没有执行记录。切回或重启后应显示已保存的元数据和 raw result 不可用。父脚本超时取消 Bash 时，运行结束的调用树与重启后的检查面板均应保留 Pi 记录的取消状态。

## Pending namespaces

让模型在工具注册前执行 Codemode 脚本。自 Pi 1.10.0 起，`codemode.reachesTools` 返回空数组，脚本执行时会等待通过 `pi.registerPendingNamespace` 声明的工具。驱动只控制连接时机和工具返回值，调用、超时、取消、持久化及恢复由原版 Pi 执行。

- `PENDING-LATE` 调用 `tools.Late.Search`。等待时应看到 `late__Search` 和 `1 call · 1 running`。此时只有父工具启动，更新事件的 `details.calls` 已记录以 `/?` 结尾的占位 ID、名称、参数和运行状态。看到该帧才注册工具。实际子调用启动后名称变为 `late__search`，仍只有一行。放行结果后 Codex 和 Claude 应显示 `1 call · 1 completed`，Antigravity 应显示 `1 call · 1 ok`。三个主题都应显示 `LATE-TOOL-OK`，最终 ID 与子调用事件一致。
- `PENDING-CAUGHT` 并发调用三个尚未就绪的工具。连接被拒和连接后找不到工具这两项由脚本捕获，外层脚本成功。默认第三项在脚本退出时被取消，卡片应显示 `3 calls · 2 failed · 1 cancelled`。加 `--pending-timeout` 则等待 Pi 原生的一分钟连接期限，卡片应显示 `3 calls · 3 failed`。
- 三项共用同一个 `<parent>/?`，没有子工具启动事件，会话也没有 `nestedCalls`。核对主卡片的每项名称和状态，再用 `/inspect` 打开 Calls，按 ↓ 逐项核对错误原因、取消状态和原始结果不可用提示。合成凭据在事件中保留原值，在终端应显示 `[redacted]`。用 `/quit` 退出后，通过 `--continue` 在新进程里复查卡片和 Calls，不能出现 `0 calls` 或 `No calls`。

## Drive

先完成所选主题验收的 Launch 和 Doctor。以下各次运行使用单独安装、独立 Pi 配置与真实 PTY，串行执行。

```bash
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-codex-ui/scripts/remote-pty.py codex-ui regular
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-codex-ui/scripts/remote-pty.py codex-ui fullscreen
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-codex-ui/scripts/remote-pty.py claude-code-ui regular
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-codex-ui/scripts/remote-pty.py antigravity-ui regular
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-codex-ui/scripts/remote-pty.py claude-code-ui fullscreen
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-codex-ui/scripts/remote-pty.py antigravity-ui fullscreen
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-codex-ui/scripts/remote-pty.py codex-ui regular --no-color
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-codex-ui/scripts/remote-pty.py claude-code-ui regular --no-color
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-codex-ui/scripts/remote-pty.py antigravity-ui regular --no-color
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-codex-ui/scripts/remote-pty.py codex-ui regular --pending-timeout
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-codex-ui/scripts/remote-pty.py claude-code-ui regular --pending-timeout
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-codex-ui/scripts/remote-pty.py antigravity-ui regular --pending-timeout
pnpm test test-support/__tests__/remote-tool-host-contract.test.ts test-support/__tests__/remote-tool-preview.test.ts
```

离线模型只发出预设工具调用。Pi 启动本地 stdio 服务、处理进度与超时、执行脚本及持久化会话，无需网络凭据。Pi 1.11.0 仅在 Windows 支持原生 PowerShell。验收在 Linux 和 macOS 始终用同名夹具核对嵌套渲染，即使 PATH 上有 `pwsh`。Windows 上 PATH 缺少 `pwsh.exe` 和 `powershell.exe` 时也使用该夹具。定向宿主契约测试另验两种解析器加载顺序、未知工具透传、`NO_COLOR=1` 的原始输出不含 ANSI、已知 `models.*` 成本及主题 token 变化。旧的 [Codemode 旅程](codemode.md)覆盖取消、历史恢复与自定义按键。

## Evidence and cleanup

证据目录为 `.tmp/test-results/<profile>-remote-<mode>-<id>/`，无色和连接超时变体分别带 `-no-color` 和 `-timeout`。结合 `journey.json` 内的阶段画面与色带、`events.json`、`sessions/`、原始终端字节和 `workspace/active.html`、`workspace/other-branch.html` 核对结果。失败时先读 `failure.txt` 和最后一帧。确认全部 `processes[].stopped/groupStopped` 和 `scratchRemoved` 为真。保留证据，后续重跑生成新的目录。
