# Claude Code UI

在隔离配置中用原版 Pi 安装 `extensions/claude-code-ui`，从空配置启动普通和全屏 TUI。

## Sub-features

| Feature ID | Required observations |
| --- | --- |
| `claude-welcome` | 宽屏显示陶土色圆角欢迎卡、像素方块 Clawd、模型与思考等级、工作目录、Git 分支和 Pi 快捷键。77 列显示单栏，78 列显示双栏。 |
| `claude-composer` | 草稿区及上下细线保留默认终端背景，草稿以 `❯ ` 开头。插入 `!` 时两条细线、提示符和底栏 `! for bash mode` 即时切成粉红色，删除后恢复。 |
| `claude-working`、`claude-footer` | 真实 Shift+Tab 循环思考等级，底栏保持左侧思考等级及右侧模型、Git 分支和 `Context left: X%`。流式响应期间核对输入框上方的陶土色 spinner、变色动词、计时变化、`esc to interrupt` 与 token 数，以及底栏的实时速率。宿主任务结束后复查状态清除。 |
| `claude-messages` | 提交消息的 `❯ ` 和助手正文的 `● ` 位于首行。思考块标题为 `∴ Thinking…`，正文为淡灰斜体，Ctrl+T 在正文与 `∴ Thinking… (ctrl+t to expand)` 之间切换。 |
| `claude-tools` | 执行真实工具并对照工具结束事件、文件字节和终端帧。核对独立与分组 Read、Bash 失败及截断、Write 行数、Update 增删行数与红绿 diff，以及 grep/find/ls 的 Search/Glob/List 标题和连接符。通过[编辑路径旅程](../../verify-pi-codex-ui/scripts/README.md#resolved-edit-target)核对 `● Update(path)` 在文件回退和精确命中时的路径，缩至 48 列后复查。Ctrl+O 展开并再次折叠，同一工具结果的内容显隐随之变化。覆盖 360 行文件时，折叠预览显示红绿符号及增删各 320 行，展开后可见末行 `new-359`。用 `git apply -p0` 将结束事件中的补丁应用到原文件副本，逐字节比对写入结果。 |
| `claude-lifecycle` | 安装记录只包含 Claude 包，主题发现只有该包主题。重启同一配置，并结合 `session_start` 的原因、设置文件、header 和 composer，核对 `/reload`、`/fork`、`/new`、`/resume` 后的界面。 |
| `claude-keybindings` | 默认、改键和解除绑定三种配置。按新键循环思考、隐藏思考、展开搜索结果和中断活动流。修改磁盘配置后执行 `/reload`，对照同一条历史中的折叠思考与三类工具摘要，以及欢迎卡和宽底栏；解除绑定时检查空括号和残余按键短语。 |
| `claude-pi-host` | 在独立安装包执行[宿主边界旅程](../../verify-pi-codex-ui/scripts/README.md#pi-host-boundary)，比对删除键改绑前后、`@-` 补全及引用列表配色。用量记录触发重绘后，核对自定义页脚和下一轮 Working。在会话树选中当前用户叶子，核对回填、父节点和编辑重提。 |

## How to get to it (user POV)

安装 Claude Code UI 后启动新的 Pi 进程。欢迎卡和输入框在打开会话时显示。提交请求可观察 Working、回复与工具输出。使用原生命令重载扩展或更换会话。

## Driving it with PTY

遵循 [Drive](../SKILL.md#drive) 运行两种模式。按 `journey.json` 中的 `assertions[].feature` 定位对应断言。`claude-keybindings` 对应 [keybinding_case](../scripts/cli.py)，核对 `hidden Thinking updates after reload` 帧与 F4 中断事件。`claude-pi-host` 对应 [verify_pi_host](../../../../test-support/terminal/pi_host_journey.py)，结合按键、帧、`events.json` 与归档会话复查。

## Gotchas

模型响应来自离线夹具，工具执行和持久化由真实宿主完成。PTY 记录单元格的默认背景与实际 ANSI 颜色，窗口透明度、字体及像素效果需要物理终端。清理与证据位置见[Evidence and cleanup](../SKILL.md#evidence-and-cleanup)。
