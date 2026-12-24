---
name: verify-pi-antigravity-ui
description: "Verify the standalone Antigravity UI package, Prompt Cockpit, transcript, tools, and Working lifecycle on stock Pi in regular and fullscreen terminals."
---

# Verify Pi Antigravity UI

## Launch

在仓库根目录构建。使用 Conda 环境 `codex-py312` 中的 `pyte==0.8.2`，PATH 需提供 `git`、`rg` 和 `fd`（或 `fdfind`）。

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build:antigravity-ui
```

每次终端旅程由驱动启动 Pi。看到 `Welcome to Pi`、蓝色 `>` 提示符与上下分隔线后，输入区可用。46 列时欢迎区以 `▴ Pi` 开头。

## Doctor

```bash
conda run -n codex-py312 python test-support/terminal/package_health.py extensions/antigravity-ui
```

检查 Pi 1.11.0 版本、构建入口和主题清单。驱动会在安装及每次启动前保存预检结果。

## Drive

```bash
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-antigravity-ui/scripts/cli.py regular
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-antigravity-ui/scripts/cli.py fullscreen
```

驱动使用 `pnpm pack` 生成发布 tarball，再将解包目录交给原生 `pi install`。每种模式各自使用空白 Pi 配置，并通过主题发现和终端画面确认加载了目标包。模型回复由离线夹具提供，文件、Bash 和会话由真实 Pi 执行。

在[终端旅程](features/terminal.md)中核对普通与 Shell 输入的 `>` 配色、单行消息上下的透明留白，以及多行 Razor Strip 的蓝色竖轨和底色。核对 20/35 列链接的目标、OSC 8 和续行条带，以及普通空格与全角空格路径的 Edit 标题。缩窄终端后检查列表续行，切换到 `NO_COLOR=1` 后检查历史消息的字面 `>` 和默认背景。

继续串行运行[远程工具验收](../verify-pi-codex-ui/features/remote-tools.md#drive)中的 `antigravity-ui` 普通、全屏、无色和连接超时入口，以及 [Working 验收](features/working.md)。[行为索引](features/README.md)列出各入口对应的可观察结果。

[共享渲染旅程](../verify-pi-codex-ui/features/rendering.md)覆盖已挂载组件与新建组件的等价性，通过真实 Bash 输出验证折叠、缩放及会话恢复。

改动技能菜单、草稿提及、技能栏、激活卡片或带技能的 Razor Strip 时，按 [Inline Skills 组合验收](../verify-pi-inline-skills/SKILL.md#drive)构建并运行两种加载顺序的普通和全屏模式。

## Verification self-check

选取旅程与汇报结果前，核对行为索引是否覆盖受影响的入口、结果与副作用，再确认截图、终端帧和事件能否揭示可能的错误。列出缺少证据的目标，补齐后重跑。

## Evidence and cleanup

等待驱动退出后再用 `du`、`find` 等命令递归查看证据目录。宿主配置隔离检查会核对临时目录中 `unused-agent` 的访问时间，运行期间遍历目录可能触发误报。

在 `.tmp/test-results/antigravity-ui-cli-<mode>-<id>/` 核对 `pack.stdout`、`install.stdout`、`doctor-*.json`、`journey.json`、`events.json`、`terminal-*.ansi` 和归档的会话。用 `journey.json` 的按键记录、文本和逐列样式核对画面关联。失败时检查 `failure.txt` 和阶段快照。确认每个进程的 `stopped`、`groupStopped` 和本次 `scratchRemoved` 均为真。保留证据，重跑时使用新目录。
