# Terminal journey

## Sub-features

- 120 列显示五行棱镜徽标、Pi 版本、模型、思考档位、工作目录、Git 分支和快捷提示。64 列保留徽标和精简提示，46 列收拢成两行 `▴ Pi`。
- 上分隔线跟随 `Shift+Tab` 更新六格思考条。普通输入的 `>` 提示符使用蓝色 `accent`。`!` 和 `!!` 草稿分别显示 Shell 标识，`>`、上分隔线和下分隔线已点亮部分改用琥珀色 `bashMode`。
- **Yield-to-Text** 在空闲或输入短草稿时保留完整思考档位、上下文余量和底栏快捷键。首行文字（含软件光标）距上方标签只剩 3 列时，仅保留六格思考条。末行同样逼近下方读数时，余量充足仅保留相环，余量偏低（≤30%）或告急（≤10%）时仍显示百分比。底栏快捷键让位，模型、路径和分支保持原位。自然折行后短末行恢复完整读数和快捷键，仍然拥挤的首行保持六格思考条。
- **Horizon + Dial** 按剩余比例从左向右点亮下分隔线，交界处为高亮 `━`，未点亮部分为 `borderMuted` 色的 `─`。右侧显示相环、剩余百分比和剩余 token 数，如 `◑ 52% · 66.1k`。相环随余量下降依次显示 `●`（≥88%）、`◕`（≥63%）、`◑`（≥38%）、`◔`（≥13%）和 `○`（<13%）。`!!` 的输出不消耗上下文，`!` 执行同一命令后余量下降。
- `NO_COLOR=1` 时用 `━` 与 `─` 区分两段，分隔线内容不含 SGR。`/compact` 后若宿主暂时无法估算用量，则显示虚线 `╌` 和 `◌ compacted · —`，拥挤时仅显示 `◌`。
- **Razor Strip** 用户历史消息以 `▎ > ` 开头。单行消息只有一行 `#232934`（`vars.userBg`）底色，`userMessageBg` 为空字符串，上下各一行留白使用终端默认背景。多行消息的行内代码、内部空行、无序和有序列表及折行续行均保留连续的 Google Blue（`borderAccent`）左轨 `▎`，底色铺满正文区。围栏代码块保留原生 Markdown 渲染。
- 链接的标签和目标按 `markdown.showLinkUrls`、终端能力及文件存在性显示。`Link` 帧在 20 列隐藏本地 `design.md` 的目标并保留单行 `See doc now`，在 35 和 20 列显示 `https://pi.dev`，禁用超链接时也保留可见网址。每行都有左轨、条带底色和两侧边距。
- `NO_COLOR=1` 时，用户历史消息以字面 `> ` 开头，正文和上下留白均使用默认背景，左侧无 `▎` 或引用线 `│`。
- 助理和思考正文分别显示 `✦`、`✧`。Ctrl+T 折叠思考并显示当前按键。Read 合并两个文件，grep 显示 `Searched`，Bash 区分成功、退出码 7 和超时，Edit 与 Write 显示真实变更。`▸ Edited` 在原宽与 48 列显示[补丁命中的路径](../../verify-pi-codex-ui/scripts/README.md#resolved-edit-target)。Ctrl+O 展开差异时，新增和删除行只给正文轨右侧上色。
- `/reload` 后欢迎区、底栏与已折叠思考同步更新快捷键。实际按 F2 展开思考、按 F5 切换思考档位。

## How to get to it (user POV)

安装 Antigravity UI 后启动 Pi，连续输入一行文字直至自然折行，观察上下标签和底栏快捷键分别收起与恢复。清空草稿后，用 `!!` 和 `!` 依次执行同一条长输出命令，观察余量变化。在已有对话中运行 `/compact` 查看压缩后的读数。发送能触发工具的请求，在正文出现后按 Ctrl+T 或 Ctrl+O。改变终端宽度可查看欢迎区和分隔线变化。

先发送一条短消息，再粘贴并发送含行内代码、空行、长列表项和围栏代码块的消息。将终端从 120 列缩至 48 列，查看列表续行的左轨和右缘。以 `NO_COLOR=1` 重启 Pi，发送短消息并核对历史行开头的 `>`。

## Driving it with the PTY

执行 [Drive](../SKILL.md#drive) 的两条终端命令。驱动安装真实发布包，在隔离 Git 目录中输入按键、缩放终端、核对文件字节和宿主事件。大文件覆盖写入 360 行并回放 Pi 事件中的补丁。随后运行 [Pi host boundary](../../verify-pi-codex-ui/scripts/README.md#pi-host-boundary)。

独立安装旅程用 `--no-skills` 启动 Pi。涉及行内技能时，另按 [Antigravity 组合旅程](../../verify-pi-inline-skills/features/theme-bridge.md#antigravity)验证 `$`、`＄`、`￥` 补全，复查 `/` 和 `@` 仍使用宿主菜单，再从草稿跟踪同一次提交的激活卡片、条带、模型请求与会话原文。

在 `journey.json` 的 `Observe Antigravity transcript` 中核对单行底色与上下留白。对照 `Razor Strip at 120 columns` 和 `Razor Strip at 48 columns` 的 `styleRuns`，逐行检查从左轨到正文末列的背景。Pi 默认在正文左右各留一列边距。用 `NO_COLOR history proof` 核对无色历史行。

链接场景分别启动独立进程。用 `journey.json` 中 `Link` 帧的 `process` 和 `rawOffset` 找到对应 ANSI，检查 `doc` 上的 OSC 8 开闭序列和真实文件 URI 或网址。禁用链接时没有非空 OSC 8 目标。对照 `events.json` 的模型输入与会话中的原始 Markdown。真实终端的点击行为需另验。

在 `journey.json` 中对照 `thinking gap 4`、`thinking gap 3`、`context gap 4`、`context gap 3` 和 `Soft wrap restores lower label and keys`，检查光标跨过让位边界时的相邻帧。驱动用真实 Bash 输出逐步填充离线模型的 128k 窗口，依据 `events.json` 中的 `audit_context` 记录核对每次余量。检查 `Low context crowded draft` 与 `Critical context crowded draft` 的百分比，再对照同一会话的 `NO_COLOR horizon` 和 `Unknown usage after compaction`。

## Gotchas

Pi 1.11.0 的项目未受信任提示可能在欢迎区与输入分隔线之间换行显示。46 列断言允许该提示出现在两行紧凑标题之后，采集的屏幕保留提示全文。

`NO_COLOR=1` 下，插件的 Markdown 转换器不写入 SGR。Pi 1.11.0 仍会给历史行应用 `userMessageText` 前景和 Markdown 粗体，也会反显输入区的软件光标。历史行按字面文本和背景验收，输入行与分隔线按原始字节检查，输入行排除宿主光标的反显序列。

证据是终端文本、样式单元格和原始 ANSI。要复查某个状态，按快照名查找对应按键和终端尺寸。字体像素效果需在真实终端查看。
