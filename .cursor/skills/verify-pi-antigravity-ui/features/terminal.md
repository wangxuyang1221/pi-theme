# Terminal journey

## Sub-features

- 120 列显示五行棱镜徽标、Pi 版本、模型、思考档位、工作目录、Git 分支和快捷提示。64 列保留徽标和精简提示，46 列收拢成两行 `▴ Pi`。
- 上分隔线跟随 `Shift+Tab` 更新六格思考条。`!` 和 `!!` 草稿分别显示 Shell 标识，边线和提示符改用琥珀色。下分隔线显示 Pi 的已用上下文，例如 `!!` 执行后保持原值，`!` 执行同一命令后增加。
- 用户、助理和思考正文分别显示 `▴`、`✦`、`✧`。Ctrl+T 折叠思考并显示当前按键。Read 合并两个文件，grep 显示 `Searched`，Bash 区分成功、退出码 7 和超时，Edit 与 Write 显示真实变更。Ctrl+O 展开差异时，新增和删除行只给正文轨右侧上色。
- `/reload` 后欢迎区、底栏与已折叠思考同步更新快捷键。实际按 F2 展开思考、按 F5 切换思考档位。

## How to get to it (user POV)

安装 Antigravity UI 后启动 Pi，在输入区键入 `!` 或 `!!` 查看 Shell 提示。发送能触发工具的请求，在正文出现后按 Ctrl+T 或 Ctrl+O。改变终端宽度可查看欢迎区和分隔线变化。

## Driving it with the PTY

执行 [Drive](../SKILL.md#drive) 的两条终端命令。驱动安装真实发布包，在隔离 Git 目录中输入按键、缩放终端、核对文件字节和宿主事件。大文件覆盖写入 360 行并回放 Pi 事件中的补丁。随后运行 [Pi host boundary](../../verify-pi-codex-ui/scripts/README.md#pi-host-boundary)。

## Gotchas

Pi 1.10.0 的项目未受信任提示可能在欢迎区与输入分隔线之间换行显示。46 列断言允许该提示出现在两行紧凑标题之后，采集的屏幕保留提示全文。

证据是终端文本、样式单元格和原始 ANSI。要复查某个状态，按快照名查找对应按键和终端尺寸。字体像素效果需在真实终端查看。
