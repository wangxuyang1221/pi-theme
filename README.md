# pi-theme

简体中文 | [English](README.en.md)

为 [Pi Coding Agent](https://github.com/earendil-works/pi) 提供三个可独立安装的终端界面插件。每个插件自带布局和配色。

## Requirements

- Linux 或 macOS。原生 Windows 不在支持范围内。
- Node.js `>=22.19.0`，pnpm `11.9.0`。
- Pi `1.11.0`。开发依赖与 peer dependencies 均固定为此版本，其他版本需另行验证。通过本地目录安装时请同时用 `pi --version` 核对实际启动的宿主版本。
- 建议使用支持 24-bit color 的终端。在 GNU `screen` 下，Pi `1.11.0` 默认回退到 256 色；如需启用真彩色，请显式设置 `PI_TRUE_COLOR=1` 或 `terminal.trueColor`。
- 若用户在 `models.json` 中手写了 OpenRouter chat-completions 图片模型，升级到 Pi `1.8.0` 或更高版本时须按上游说明将 `"api": "openrouter-images"` 改为 `"openrouter-chat-images"`（`openrouter-images` 现指向 `POST /images`）。

## Install

先构建仓库，再选择一个界面插件安装。各界面插件都接管编辑器、底栏和工具渲染，每个 Pi 会话只启用一个。

```bash
git clone https://github.com/wangxuyang1221/pi-theme.git
cd pi-theme
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
```

| Plugin | Theme | 在仓库根目录执行安装 |
| --- | --- | --- |
| Codex UI | `codex-pi` | `pi install "$PWD/extensions/codex-ui"` |
| Claude Code UI | `claude-code` | `pi install "$PWD/extensions/claude-code-ui"` |
| Antigravity UI | `antigravity-pi` | `pi install "$PWD/extensions/antigravity-ui"` |
| Inline Skills | —（无主题，可与任意界面组合） | `pi install "$PWD/extensions/inline-skills"` |
| Fast Mode | —（无主题，可与任意界面或原版 Pi 组合） | `pi install "$PWD/extensions/fast-mode"` |
| File Opener | —（无主题，可与任意界面或原版 Pi 组合） | `pi install "$PWD/extensions/file-opener"` |

重启 Pi 即可进入选定的界面。Pi 的安装记录指向本地目录，更新源码后运行对应的 `pnpm run build:codex-ui`、`pnpm run build:claude-code-ui`、`pnpm run build:antigravity-ui`、`pnpm run build:inline-skills`、`pnpm run build:fast-mode` 或 `pnpm run build:file-opener`，再重启 Pi。

切换插件时，用 `pi list` 查出当前安装来源，执行 `pi remove <source>`，再安装另一个插件并重启 Pi。会话内的主题选择器只调整当前界面的配色。

## Everyday use

| Action | Command or input |
| --- | --- |
| 检查最近一次 codemode 调用 | `/inspect` |
| 展开工具输出 | 默认 `Ctrl+O`，遵循 Pi 的 `app.tools.expand` 绑定 |
| 复制最近一条已完成回复的正文 | 在输入框提交 `/copy` |
| 在输入框任意位置激活并组合多个 Skill（需安装 `inline-skills`） | 输入 `$<skill-name>`（中文标点模式下也支持 `＄`/`￥` 触发补全），可用 `/inline-skills style fg\|chip\|none` 与 `/inline-skills bar on\|off` 调整显示 |
| 切换 ChatGPT 订阅模型的 Fast / Ultrafast 推理档位（需安装 `fast-mode`） | 支持 Fast 的 ChatGPT 订阅模型默认开启 Fast；输入 `/fast` 打开当前账号与模型支持的档位菜单，或使用 `/fast off\|fast\|ultra\|status` 及启动参数 `--service-tier default\|priority\|ultrafast` |
| 在助手回复中直接点击或用键盘打开本地文件并定位行列（需安装 `file-opener`） | 零配置默认走系统关联；支持普通文本、行内代码、Markdown 本地链接及 `:line`/`:line:col`/`#Lline`/`:line-end` 定位；按终端/全屏点击或提交 `/open`（另支持 `/open config\|status\|reload`），自定义关联写在 `~/.pi/agent/file-opener.json` |

### Antigravity UI

`antigravity-ui` 提供 Antigravity CLI 风格的终端界面与 Material Dark 配色（`antigravity-pi`），采用“状态长在它影响的位置”的提示舱布局。

- **棱镜欢迎区**：无外框 5 行半块棱镜 **`A`** 徽标，右侧展示 `Welcome to Pi vX`、模型与思考档位、工作目录与 `⎇ branch` 分支以及蓝键灰字快捷提示；窄于 60 列自动收拢为 2 行无徽标头部。
- **状态分隔线输入框与 `!` / `!!` Shell 模式**：透明背景配上下 `─` 分隔线与 `>` 提示符；上分隔线内嵌 6 格渐变思考档位条（`thinking ▰▰▰▰▱▱ high`，`max` 档整线呈棱镜渐变）与滚动/Shell 标识（区分 `! shell` 与不入上下文的 `!! shell · no context`），下分隔线以 Horizon 渐变地平线水位轨与 5 档相环读数展示剩余上下文（`◑ 58% · 116k`，`/compact` 后呈虚线 `◌ compacted · —`）；长输入贴近右侧时自动文字让位（上行收为思考条、健康下行收为单格相环、底栏隐藏提示且不引起左侧或速度徽章跳宽，低余量 `≤30%` 保持告警数值可见）；Shell 模式下分隔线与提示符切为琥珀色，与 `codex-ui` 红、`claude-code-ui` 粉区隔。
- **跑马灯工作状态与底栏**：运行期在输入框上方展示单向蓝色跑马灯（`NO_COLOR=1` 自动退化为粗细扫光，`REDUCED_MOTION=1` 退化为静态 `▴`）、计时、流式 token、实时接收速率与 `esc Interrupt`；底栏采用原子候选级联展示模型、`fast-mode` 速度徽章（双闪电永不截断）、目录/分支与键位提示。
- **消息与工具流**：用户历史消息以透明 `userMessageBg` 去除宿主 3 行纯色大框，改为紧致 1 行起高、满宽 `#232934` 底纹与 Google 蓝 `▎` 左轨的 `▎ > ` 条带（多行正文、行内代码、内部空行与列表连续满宽且自动折行对齐，围栏代码块保留原生 Markdown，`NO_COLOR=1` 退化为字面 `> `）；助手正文以 `✦ ` 开头，思考块以 `✧ ` 开头（折叠显示 `✧ Thinking · <key> to show`）；Read/Explore/Bash/Edit/Write/MCP/Codemode 统一采用 `▹`（待定）/ `▸`（运行与完成）/ `✕`（失败）/ `⊘`（中止与超时）标记与 `  │ ` 正文轨，Edit/Write Diff 仅在轨道右侧渲染红绿底色。

### Claude Code UI

`claude-code-ui` 提供 Claude Code 2.x 风格的终端界面，配色针对深色半透明终端调校。

- **欢迎卡片**：双栏陶土色圆角框与像素方块 Clawd 图标，展示当前模型、思考等级、快捷提示与工作目录/Git 分支；窗口窄于 78 列时自动收拢为单栏。
- **输入框与 `!` Bash 模式**：透明背景双细线输入框与 `❯ ` 提示符；输入 `!` 时边框、提示符和底栏即时切换为粉红 Bash 态提示。
- **工作状态与底栏**：输入框上方显示陶土色闪烁图标、流光动词与 `(esc to interrupt · 计时 · ↓ N tokens)`（中断提示默认 `esc`，跟随 Pi 的 `app.interrupt` 绑定）；底栏左侧展示与 Pi 真实 `app.thinking.cycle`（默认 `Shift+Tab`）联动的 `⏵⏵ thinking: <level>`（Bash 模式下提示遵循 `app.interrupt`），右侧展示模型、Git 分支、剩余上下文比例及实时接收速率。
- **消息与工具流**：用户消息带 `❯ ` 前缀，助手正文首段带 `● `，思考块以 `∴ Thinking…` 淡灰斜体显示（折叠后遵循 Pi 的 `app.thinking.toggle` 绑定，默认显示 `∴ Thinking… (ctrl+t to expand)`）；工具按 `● Read(path)` / `● Read N files`、`● Bash(cmd)`、`● Update(path)`（附 `Added X lines, removed Y lines` 与红绿 Diff）、`● Write(path)`（附 `Wrote N lines to ...`）、`Search`/`Glob`/`List`，以及直连 MCP（`● server/tool(args) · 状态`）、MCP 资源工具、`ToolSearch` 与主题化的 `● Code Mode` 嵌套树和圆角 `/inspect` 弹窗渲染，统一使用 `  ⎿  ` 分支连接符。

### Codex UI

`codex-ui` 对齐 Codex CLI v0.172.0 的终端视觉层级并保留 Pi 品牌：无边框双行 `>_ pi (vX)` 头部、带 `› ` 双列提示符的实色背景输入框（`!` Shell 模式切换为亮红提示符与 `Shell mode` 标识，`max` 思考等级显示金色提示符），以及 2 空格缩进、柔化 Catppuccin 配色底栏（展示模型、思考等级、工作目录、裸 Git 分支名及 `Context N% left` 剩余上下文比例）。

- 思考文本在原生消息位置以 `• ` 开头、原生淡灰斜体 Markdown 显示（不包裹引用竖线，保留正常绿色 Markdown 引用样式）。`Ctrl+T` 折叠后不占额外行（零行隐藏），在启用鼠标的 fullscreen 模式下仍支持点击单块折叠。
- 连续 Read 归并显示在 `• Exploring / Explored` 下，折叠时合并为紧凑的 `  └ Read a.ts, b.ts` 文件列表，展开后显示带行号的内容；`grep`/`find`/`ls` 同样按 `• Explored` + `Search`/`List` 渲染。Bash 按 `• Running / Ran / Exited (status N)` 配合语法高亮命令渲染，折叠时显示末尾三行暗色输出与 `… +N earlier lines`（无输出显示 `(no output)`），展开后展示完整换行命令（`  │ `）与全部已捕获输出，输出截断时在正文下方提示完整输出路径或保存失败原因；PowerShell 按 `• Running / Ran / Failed` 与尾三行折叠/完整展开输出渲染。
- Edit 和 Write 显示 `• Edited / Added <path> (+A -R)` 标题与贴合符号列、满宽背景的自动换行 diff（折叠预览 3 个显示行），补丁失败显示粗体洋红 `✘ Failed to apply patch`。
- 运行期间，输入框上方 0 列对齐显示呼吸闪烁圆点与逐字扫光 `• Working (0s • esc to interrupt)`，状态栏右侧保留 12 列估算接收速率槽位。统计口径见 [Working 与速率说明](docs/codex-working-rate.md)。
- 直接 MCP 工具（`mcp__<server>__<tool>`）按 `• Calling / Called / Failed / Interrupted / Timed out <server>/<tool>` 与 5 个视觉行折叠预览渲染（敏感参数脱敏，展开支持 JSON 格式化高亮）；MCP 资源工具（`list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`）与 `tool_search` 归入 `• Exploring / Explored` 结构化摘要。
- codemode 遵循当前主题皮肤显示嵌套调用树（支持嵌套 `read`/`bash`/`edit`/`write`/`grep`/`find`/`ls`/`powershell`、MCP 与 `models.*` 费用展示，并支持 Pi HTML 导出）。`/inspect` 可切换 Calls、Script（JS 语法高亮）和 Output，分别检查子调用与父脚本输出。重启后只能恢复宿主保存的信息，缺失详情会明确标注。

普通回复与用户消息均沿用原生 Markdown 顶层块排版（不添加外层列表缩进）。显示转换不修改会话原文或模型上下文。`/copy` 复制回复正文；终端选择复制保留显示出的原生排版与换行。

所有消息与自绘工具（Read、Bash、Edit、Write、codemode）均遵循 Pi 的 `Output padding` 设置（默认 `1`），保持统一左右边距；若希望贴边显示，可在 `/settings` 中将 `Output padding` 设为 `0`。主题只控制终端单元格颜色，字体、窗口透明度和模糊效果由终端配置决定。

默认 Read 和 Bash 读取 Pi 全局设置及受信任项目的 `.pi/settings.json`，保留 `shellCommandPrefix`、`shellPath` 和 `images.autoResize`。配置损坏或不可读时，这两个工具拒绝执行并提示修复；修复后用 `/reload` 或重启刷新配置。SDK 自定义配置与执行器的接入参数见 [codex-ui 入口](extensions/codex-ui/src/index.ts)。

## Upgrading

旧版通过 `pi install "$PWD"` 安装了整个仓库。升级时，在原仓库根目录运行 `pi remove "$PWD"`，然后按上表构建并安装所需插件，重启 Pi。原来使用 Claude 布局的用户请选择 `claude-code-ui`。

从多扩展版本升级时，重新构建并重启 Pi。若曾为旧版 MCP 扩展在 Pi 设置的 `extensions` 中添加 `"-builtin:mcp"`，移除该项即可恢复 Pi 内置 MCP。需要旧扩展处理的会话可用升级前的版本继续。

## Development

`pnpm run check` 执行构建、类型检查、离线测试、宿主加载和发布清单检查。运行终端验收及配置提交钩子的说明见[测试文档](docs/testing.md)。

## License

本项目使用 [MIT 许可证](LICENSE)。
