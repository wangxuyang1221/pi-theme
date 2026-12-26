---
name: verify-pi-antigravity-ui
description: "Verify the standalone Antigravity UI package, Prompt Cockpit, transcript, tools, and Working lifecycle on stock Pi in regular and fullscreen terminals."
---

# Verify Pi Antigravity UI

## Launch

按[终端环境说明](../verify-pi-codex-ui/scripts/README.md#python-environment)检查 Python，再按[主题构建说明](../verify-pi-codex-ui/scripts/README.md#theme-setup)安装依赖并构建 Antigravity UI。

```bash
pnpm run build:antigravity-ui
```

看到 `Welcome to Pi`、蓝色 `>` 提示符与上下分隔线后，输入区可用。46 列时欢迎区以 `▴ Pi` 开头。

## Doctor

```bash
"${PI_PYTHON:-python3}" test-support/terminal/package_health.py extensions/antigravity-ui
```

检查 Pi 四包版本是否与仓库锁定版本一致，核对构建入口和主题清单。驱动会在安装及每次启动前保存预检结果。

## Drive

```bash
"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-antigravity-ui/scripts/cli.py regular
"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-antigravity-ui/scripts/cli.py fullscreen
```

驱动使用 `pnpm pack` 生成发布 tarball，再将解包目录交给原生 `pi install`。每种模式各自使用空白 Pi 配置，并通过主题发现和终端画面确认加载了目标包。模型回复由离线夹具提供，文件、Bash 和会话由真实 Pi 执行。

按[终端旅程](features/terminal.md)核对提示舱、Razor Strip、20/35 列链接、OSC 8 和 Edit 标题。缩窄后复查列表续行，以 `NO_COLOR=1` 重开后检查历史行前缀和背景。

继续串行运行[远程工具验收](../verify-pi-codex-ui/features/remote-tools.md#drive)中的 `antigravity-ui` 普通、全屏、无色和 `--pending-timeout` 入口，以及 [Working 验收](features/working.md)。[行为索引](features/README.md)列出各入口对应的可观察结果。

运行[共享渲染旅程](../verify-pi-codex-ui/features/rendering.md)的 `antigravity-ui` 入口，核对组件等价性、真实 Bash 截断及恢复后的工具卡。

改动技能菜单、草稿提及、技能栏、激活卡片或带技能的 Razor Strip 时，按 [Inline Skills 组合验收](../verify-pi-inline-skills/SKILL.md#drive)构建并运行两种加载顺序的普通和全屏模式。

## Verification self-check

选取旅程与汇报结果前，核对行为索引是否覆盖受影响的入口、结果与副作用，再确认截图、终端帧和事件能否揭示可能的错误。列出缺少证据的目标，补齐后重跑。

## Evidence and cleanup

等待驱动退出后再用 `du`、`find` 等命令递归查看证据目录。宿主配置隔离检查会核对临时目录中 `unused-agent` 的访问时间，运行期间遍历目录可能触发误报。

在 `.tmp/test-results/antigravity-ui-cli-<mode>-<id>/` 核对 `pack.stdout`、`install.stdout`、`doctor-*.json`、`journey.json`、`events.json`、`terminal-*.ansi` 和归档的会话。用 `journey.json` 的按键记录、文本和逐列样式核对画面关联。失败时检查 `failure.txt` 和阶段快照。确认每个进程的 `stopped`、`groupStopped` 和本次 `scratchRemoved` 均为真。保留证据，重跑时使用新目录。
