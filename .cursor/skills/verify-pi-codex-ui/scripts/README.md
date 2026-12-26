# Codex-ui acceptance drivers

## Python environment

在 Linux 或 macOS 上使用 Python 3.12 和 `pyte==0.8.2`。以下命令默认使用 `python3`，也可将 `PI_PYTHON` 设为已安装依赖的解释器绝对路径。使用 [Conda 环境](../../../../docs/testing.md) 时，先激活 `codex-py312`。在仓库根目录检查解释器和依赖。

```bash
"${PI_PYTHON:-python3}" -c 'import sys, pyte, importlib.metadata as m; print(sys.executable, sys.version, m.version("pyte"))'
```

`verify.mjs` 优先使用 `PI_PYTHON`。未指定时依次探测活动虚拟环境、仓库 `.venv`、PATH 中的 `python3` 和 `python`，最后检查已配置的 Conda 环境 `codex-py312`。只有能导入 `pyte` 的解释器可用。核对 doctor 的 `pythonExecutable` 和 `python`，确保与直接运行的驱动一致。

## Theme setup

三个主题的独立终端旅程都需要 PATH 中的 `git`、`rg` 和 `fd`（或 `fdfind`）。从仓库根目录执行 `pnpm install --frozen-lockfile --ignore-scripts`，再按各主题的 Launch 构建。构建会重写 `dist/`，所有构建结束后再串行启动驱动。使用隔离 HOME 时，确保 PATH 中有仓库指定版本的 pnpm，避免打包时尝试下载。

## Run

完成 [Codex UI 预检](../SKILL.md#doctor)后串行运行。每条命令使用独立配置。

```bash
"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-codex-ui/scripts/cli.py regular
"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-codex-ui/scripts/cli.py fullscreen
"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-codex-ui/scripts/headless.py
```

`cli.py` 启动仓库固定版本的原生 CLI。`model-provider.ts` 只提供离线模型响应、记录公开事件、通过验收命令读取公开上下文估算和写入合成用量，注册宿主原有 codemode 工具，并为 `/compact` 提供确定摘要。工具、QuickJS、文件、配置、session、选择器和生产 renderer 均实际运行。该路径不证明真实远程模型会生成相同响应。

CLI 驱动将 `extensions/codex-ui` 的发布 tarball 解包到隔离目录，再用真实 `pi install` 注册，核对启动画面与主题发现。到故意破坏全局配置的场景时，另启进程并用 `-e` 直接加载同一份解包产物，以便配置损坏时仍可调用工具。每次安装与启动前运行 `package_health.py` 并归档 preflight。headless 驱动使用 [health.py](health.py) 在 `doctor-headless.json` 保存版本和环境。每个场景启动前另存验证锁状态和发布文件的 SHA-256，锁被占用或构建变化时停止。失败后核对证据及清理状态，再启动新进程重试。

[驱动回归](../SKILL.md#helpers)覆盖预检、六套驱动的事件读取、输入区配色和 Bash 取消就绪断言。颜色回归向真实断言函数输入 pyte 单元格，拒绝默认、不可见、混合或错误的草稿前景；取消回归要求公开 Bash 输出事件，命令参数中的标记不算执行证据。真实 CLI 旅程仍须单独执行。

CLI、Working 与中断回归共用 [实时事件读取器](../../../../test-support/terminal/live_event_records.py)。轮询只消费以 LF 结束的 UTF-8 JSON 行，完整坏行立即报错。确认写入进程停止后用 `final=True` 校验尾字节，完整 JSON 缺少 LF 也会报错。Pi 持久化的 session 文件由各旅程按用途单独检查。

`headless.py` 分别启动原生 `--print --mode json` 和 `--mode rpc`。RPC 客户端发送 `prompt`，核对同一请求的成功响应，等待模型事件与标准输出都记录 `agent_settled`。两个入口均按工具名比对标准输出和模型事件的执行结果。工具返回的 PNG 字节需解析为 4000×40 或 2000×20，实际 shell 输出必须写入并读回文件。

只补验折行 diff 时，用 `cli.py regular --wrapped-diff` 和 `cli.py fullscreen --wrapped-diff`。在 48 列下分别写入一行和四行源文件，核对落盘字节、折叠的前三个显示行、展开后的末尾，以及省略提示与实际新增显示行数。单独验证流式思考、隐藏与恢复可使用相同的两个模式和 `--thinking`。

只补验控制字符 diff 时，可运行 `cli.py regular --controls` 和 `cli.py fullscreen --controls`。该聚焦路径实际覆盖已有 CRLF 文件、展开 diff，并检查源文件中的清屏和 OSC 标题指令没有执行；它不能代替完整 CLI 旅程。

## Pi compatibility

串行运行以下入口。PTY 使用只接收文本的离线模型，触发真实图片 Read 并核对 `imageUnsupportedByModel` 和 Ctrl+O 前后的警告。只有展开时应看到 `Read image file pixel.png [image/png]`。两种 TUI 均执行 TypeScript Edit/Write 并断言已分类关键字与无分类字元的实际 ANSI 前景。全屏旅程将 `fullscreenScrollbar` 设为 `always`，填满聊天区后，分别核对最右列的 track 和 thumb 颜色。

```bash
"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-codex-ui/scripts/cli.py regular --pi-compat
"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-codex-ui/scripts/cli.py fullscreen --pi-compat
pnpm test extensions/codex-ui/__tests__/reply-copy.test.ts extensions/codex-ui/__tests__/theme.test.ts extensions/codex-ui/__tests__/tools.test.ts
```

定向测试核对编辑器 `/copy` 跳过无正文的取消、工具或错误 turn，以及正常 `stop` 的无正文通知。测试替换了剪贴板写入，因此系统粘贴仍按 [Manual boundaries](#manual-boundaries) 验收。主题测试检查 schema URL、显式 `dark` 和宿主加载结果。工具测试检查 `text` 色变化后，已有 diff 缓存与冷渲染一致。

### Resolved edit target

Codex `--pi-compat`、Claude 与 Antigravity 独立 CLI 共用 [edit_target.py](edit_target.py)。请求 `edit` 修改 `a　b.txt`（U+3000）。先仅创建 `a b.txt`，再让两种拼写并存。逐次对照工具事件的 `---` 和 `+++`、两个文件的存在性及字节、当前工具卡的 `Edited` 或 `Update` 标题。查看 `Fallback spelling` 和 `Exact spelling` 在原宽与 48 列的帧，确保回退时显示普通空格，并存时显示全角空格。

### Pi host boundary

Codex `--pi-compat`、Claude Code UI 和 Antigravity UI 从各自的独立安装包启动，并在普通和全屏模式执行[同一组 PTY 断言](../../../../test-support/terminal/pi_host_journey.py)。三套主题首屏显示的版本号均须与仓库根目录 [package.json](../../../../package.json) 锁定的 `@earendil-works/pi-coding-agent` 版本一致。驱动从[共用首启种子](../../../../test-support/fixtures/host-first-run-settings.json)为隔离配置补齐缺失的 `radiusIntroShown: true`，保留显式设置的 `false`。各场景保留以下证据。

- 用 `--agent-dir` 指向安装目录，并将环境变量指向含哨兵配置的另一个目录。启动画面须显示目标插件，错误的 `models.json` 须产生可见警告，离线模型仍完成真实 Bash 请求。退出后复查哨兵和目录内容。用同一文件系统的对照文件校准访问时间；支持时另断言宿主没有读取哨兵或枚举目录。
- 在未设置令牌的进程从启动到退出检查 OSC 7577 缺席。在使用合成令牌的新进程中校验签名，解码参数并比对实际会话 ID、配置与会话目录、资源和限制参数。子 Bash 将收到的环境状态写入工作区，原生 `/quit` 后检查清除报文。终端模拟器是否信任并重启命令需在对应终端另测。
- 分别用 `!!` 与 `!` 执行相同的文件读取命令。通过夹具命令 `/audit-context` 记录 Pi 的公开上下文估算与会话 Bash 记录，在相同输入和输出下比对估算与排除标记。
- 在空会话中用 Alt+Enter 完成 `/cop`，核对复制处理器的空历史提示。文件补全应保留完整草稿；流式回复中排队的文本须先在待发送区可见，再出现在下一次实际模型请求中。物理剪贴板字节另行验证。

- 输入四个字符，分别使用 Shift+Backspace 与 Shift+Delete 删除光标两侧字符。在隔离配置中将两个动作改绑为 F9/F10，执行 `/reload`，检查原键保留草稿、新键按方向删除。用 Tab 接受 `@-` 匹配的文件，核对草稿恰为 `-dash-180.txt`，模型请求数不变。
- 在活动会话中把隔离的 `keybindings.json` 写成 `{broken` 并执行 `/reload`。画面应出现 `Invalid keybindings file`，主题输入框仍可输入和清除草稿，底栏仍显示模型与上下文。恢复原文件并再次重载，核对输入、底栏与重载结果，确认告警消失。
- 首启场景单独关闭种子补齐，分别用 `radiusIntroShown: false` 和缺失该字段的配置启动。Pi 1.10.0 已关闭 Radius 首启动画。普通和全屏模式均应直接显示主题标题和空输入框，全屏还应显示硬件光标。无需按 Esc，首次输入 `x` 应立即出现在编辑器，Ctrl+U 可清空。核对本次终端输出无 Radius 标题与返回提示，退出后字段仍为 `false` 或仍缺失。
- 在原生回复中渲染 `> - quoted item`，逐格核对竖线、列表符号和正文的配色与斜体。夹具通过 `pi.appendUsage()` 写入合成用量，核对会话记录、重绘出的费用及自定义页脚。
- 从隔离会话复制截至用户消息的记录，在真实 `/tree` 选择当前叶子。核对草稿原文、选中项、共同祖先和待摘要项，再编辑重提并检查模型输入。

### Bash capture

两个 `--pi-compat` 入口在宿主就绪后暂时移走各自 scratch 中的 `tmp` 目录，在原位置放入普通文件。Bash 通过 `cat` 输出超过 50 KiB 的首行和六行可辨识的尾部。退出码 0 和 7 的结束事件均须带 `fullOutputError`；分别对照当前工具卡片在 Ctrl+O 前后的标题、真实尾行、中间行的显隐，以及正文下方唯一的保存失败原因。展开原生 codemode 时，通过子调用 ID 关联 Bash 事件，只检查子工具区域中的尾行和警告。多字节夹具使子结果保持在 32 Ki 字符预算内。

驱动在 `finally` 中恢复该进程的临时目录。随后实际输出超长单行和尾随空行，核对折叠长行在右端省略，展开后包含完整行尾，正文下方的保存路径与实际文件字节对应。`journey.json` 保存每个状态的终端帧，`events.json` 保存工具结束事件。这里的 `ENOTDIR` 证明创建文件时的 open 失败；写入后期或 close 时发生的错误仍需单独的故障条件。真实 Wayland 选区、系统剪贴板及终端像素按 [Manual boundaries](#manual-boundaries) 单列。

## CLI coverage

| Feature IDs | Required observations |
| --- | --- |
| `ui-header` | 在启动快照中核对首行缩进两列的版本标题与下一行缩进五列的目录，同时检查两行前景色。组件断言见 [components.test.ts](../../../../extensions/codex-ui/__tests__/components.test.ts)。 |
| `ui-composer`, `ui-resize` | 输入时逐列检查整行背景；40/80/140 列；真实设置菜单选择 light 与 codex-pi；fork/resume 后再检查背景。保存 pyte 文本与颜色区间、原始 ANSI。 |
| `ui-status` | 在真实启动画面核对当前模型、工作目录和 context。不同宽度保存 TUI 画面。 |
| `ui-theme` | 原生 `/settings` 落盘主题。`/reload`、`/new` 后检查保存值，原生 `/fork` 与 `/resume` 后另检查 composer 颜色。fork 的多行预填须 Ctrl+C 清除。普通回复段落须保留终端 `default` 前景。用草稿、Read 动词、无语言标注的代码围栏、Read/Bash 输出、回复引用及可见的思考正文核对[主题配色](../features/layout.md#sub-features)。证据保留前景色、斜体和竖线的单元格样式。 |
| `ui-output-padding` | 隔离设置使用宿主默认 `1`。执行真实 Read、Bash、Edit、Write 和 codemode，按 Ctrl+O 展开。通过原生 `/settings` 切换 `1 → 0 → 1`，检查落盘值、同一批工具标题与用户和回复消息对齐、工具正文保持内部缩进、占满可用宽度的 codemode 输出遵循右边距。两个设置下均缩到两列检验工具贴边及进程存活，再恢复宽度检查边距。 |
| `ui-user-markdown`, `ui-reply-markdown` | bracketed paste 输入标题、嵌套列表、表格、代码围栏、引用、链接；核对真正模型请求和持久 session 原文，另检查 TUI 内容。`/copy` 的系统剪贴板部分须按下节人工补验。 |
| `ui-tool-rendering` | 普通/fullscreen 的真实命令清单保留 `/inspect` 且排除 `/lowpower`；Tab 补全 `/inspec` 成功、`/lowp` 保持原输入。reload/new/fork/resume 后重复检查。始终执行真实 write/edit/bash/codemode，保存完整折叠预览与 Ctrl+O 展开结果，核对文件字节及工具成功结果。 |
| `ui-write-added`, `ui-write-edited`, `ui-diff`, `ui-bash-preview`, `ui-expand`, `ui-error`, `ui-interrupted` | 真实新建、覆盖、Edit。覆盖 360 行时核对增删各 320 行、折叠与展开的末行显隐、事件补丁回放后的完整字节。另验超限时的 Diff unavailable、控制字符原始字节、长/多行/截断 Bash；真实 Esc 取消独立 Bash，确认延后文件未生成。Write/Edit 使用短时异步文件操作，无可观察的分阶段进度，取消证据见下方文件修改边界。 |
| `ui-shell-prefix`, `ui-shell-path`, `ui-project-trust`, `ui-settings-error`, `ui-settings-reload` | shell wrapper 真实输出；未信任项目前缀不生效；可信项目语法错误和不可读文件均阻止 read/bash；修复而未 reload 仍拒绝；reload 后恢复；重启为不信任后再次排除项目前缀。 |
| `ui-codemode-cache`, `ui-inspect-tabs`, `ui-inspect-scroll`, `ui-codemode-resume` | 真实读取累计超过 4MiB；首项缺失、末项可读；方向键/PgDn/PgUp/Shift+Tab；原生 `/resume`、`/tree` 后发后续模型请求核对已保存结果，并确认 raw cache 不从历史恢复。调用顺序、预览外失败和本地 MCP 仍运行 skill 的 codemode case。 |
| `ui-thinking-stream`, `ui-thinking-collapse`, `ui-thinking-resume`, `ui-title`, `ui-title-stop` | 在流式输出、结束与重开时核对思考首段项目符号、灰色斜体、围栏内空行和语法高亮。流中 Ctrl+T 隐藏，回复结束后仍隐藏。全屏先点击正文折叠单个思考块，再用 Ctrl+T 切换全局隐藏与可见，检查原文恢复。后续模型请求含恢复的思考，原生 `/resume` 恢复取消及错误思考，`/compact` 后保留及开关。流中 OSC 动画，settled/Esc 后静止。取消前等待本轮独有的 `CANCEL-THINKING-FIRST`。 |
| `ui-working`, `ui-receive-rate` | 运行 [Working 旅程](../features/working.md) 的 regular/fullscreen 入口，核对公开事件、工具文件、取消、input/retry/compaction、宽度、状态行、new/reload/quit。 |

## Manual boundaries

以下部分不能凭 pyte 或文件断言标为通过。执行人必须保存动作、画面和结果；缺少该证据时，对应 ID 保留 `unverified`，同时记录自动通过部分。

多行选区的真实粘贴先按 [Paste transport](#paste-transport) 校准终端通道。选区内容一致和剪贴板原始字节一致分开报告；校准不放宽下方 `/copy` 的逐字节要求。

1. `ui-composer` 的终端像素和拖选。用真实终端启动共享 `tui codex-ui`，输入含中文、ASCII、长行的三行文本。分别在 light/codex-pi、窄屏/宽屏、`/new`/`/fork`/`/resume` 后拖选输入和空白区，检查文字清晰、背景无缺口、光标无残影、选择内容与输入一致。保留当前终端配色以检验草稿是否依赖终端默认前景。pyte 的前景和背景断言只证明 ANSI 单元格语义。
2. `ui-reply-markdown` 的 `/copy`。在已允许写系统剪贴板的人工终端中，生成上述代表 Markdown，包含首尾空白、尾部 LF 和多段正文；运行 `/copy`，确认成功提示后实际粘贴到本轮文件，与当前分支最近一条可复制 assistant 的各段正文连接结果逐字节比较。取消后的非空正文也可复制。代码围栏、缩进和表格分隔线必须一致；不得先 trim 或规范化换行。普通与全屏分别留证。自动驱动不会写系统剪贴板。

## File mutation cancellation

Write/Edit 在文件操作的 await 检查点观察 AbortSignal。宿主不发布文件阶段进度，看到 Writing/Editing 标题时可能已经开始写入。真实 Esc 命中某次文件操作的分支须标为 `unverified`，除非有证据能定位按键与操作的先后。

- 宿主在下一步前观察到取消就停止。已提交的文件系统调用会先完成，同文件队列随后才释放。并行调用可能各自产生副作用，已写字节不会回滚。
- [Write 观察器](../../../../shared/ui/write-changes.ts)在同一个回调内先取旧文件快照再写入，回调返回后宿主才再次检查取消。快照期间取消仍可能留下新字节，执行失败时不生成成功 diff。
- [中断标记](../../../../shared/ui/tool-status.ts)只识别原生 `Operation aborted`，显示警告色的 `Write failed (Interrupted)` 或 `Edit failed (Interrupted)` 和原始详情。普通错误保持失败样式。

分别记录三类证据。独立 Bash 用真实 Esc 检查 `• Interrupted`、abort 事件和迟到文件缺席。[写入测试](../../../../extensions/codex-ui/__tests__/write-execution.test.ts)核对预先取消、晚取消后保留 `new` 字节且无成功补丁、下一次写入采用现存字节作基线。[状态测试](../../../../extensions/codex-ui/__tests__/tool-status.test.ts)核对 Read/Edit/Write/Bash 预先取消和序列化后的中断渲染。

## Evidence and cleanup

在 `.tmp/test-results/` 下查找每次输出的 `codex-ui-cli-<mode>-<id>/` 或 `codex-ui-headless-<id>/`。CLI 保存每次进程的 `terminal-N.ansi`、`journey.json`、动作字节、pyte 文本与颜色/斜体区间、工具事件、配置/session/工作文件副本。headless 保存原始 JSONL、stderr、工具事件、图片尺寸与文件结果。输出 `passed=true` 仅表示脚本内断言通过。

失败保留原始 failure 和证据，修复后新建一次运行，不覆盖失败记录。这些驱动不启动监听服务；真实本地 MCP 的服务清理由 codemode case 负责。SIGKILL 无法执行 finally，按 [Cleanup](../SKILL.md#cleanup) 核对本次 PID。

CLI 的 `journey.json` 和 headless 的 `summary.json` 均要求 `scratchRemoved=true`。分别核对 `processes[]` 和 `cases[]` 中每个进程的 `stopped`、`groupStopped` 均为真。共享 helper 的 `summary.cleanup=removed` 仅适用于经该 helper 启动的 case。

## Paste transport

终端可能把剪贴板中的 LF 转成输入字节 CR；canonical 模式的 ICRNL 又可能将 CR 转回 LF。raw 接收器与普通文本接收器的结果因此不能直接互换。多行选择失败时，先区分复制内容和粘贴传输，不从未知实际内容反推预期。

1. 获得样本覆盖授权后，先独立写入一段已知含 LF 的多行样本，再通过同一真实终端快捷键粘贴到严格接收器。保留原样本、预先定义的 LF/CR 两份传输预期、实际匹配文件、终端模式和退出码；未知内容不回显、不保存。校准期间不经过产品复制。
2. 产品选择前固定源文本和选区。只有本次通道已证明 LF→CR 时，才从源文本预先生成另一份传输预期，将 LF 替换为 CR，其余字节原样保留。不得 trim、删空格、补缺字或根据实际粘贴修改预期。
3. 真实复制和粘贴后，逐字节比较原始接收文件与传输预期。保留源文本、传输预期及原始接收文件三者，不将接收文件改写成源文本。该结果证明选区文字、空格及换行结构经已校准通道一致，不证明剪贴板原始字节中的 LF/CR 区别。
4. 需要复制原始字节完全一致的分支，仍须独立证明整个观察通道未转换字节。不能用校准后的内容一致结果替代 `/copy` 的原始字节要求；缺少该条件就单独保留未验证边界。
