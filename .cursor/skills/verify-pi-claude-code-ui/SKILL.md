---
name: verify-pi-claude-code-ui
description: "Verify standalone installation, session lifecycle, composer, Working, messages and tools for claude-code-ui on stock Pi in regular and fullscreen TUI."
---

# Verify Pi Claude Code UI

## Launch

按[终端环境说明](../verify-pi-codex-ui/scripts/README.md#python-environment)检查 Python，再按[主题构建说明](../verify-pi-codex-ui/scripts/README.md#theme-setup)安装依赖并构建 Claude Code UI。

```bash
pnpm run build:claude-code-ui
```

## Doctor

```bash
"${PI_PYTHON:-python3}" test-support/terminal/package_health.py extensions/claude-code-ui
```

核对宿主版本与本包 manifest 的扩展和主题入口。驱动在安装及每次启动前保存 preflight。失败时先检查证据与清理，再从干净配置重试。

## Drive

```bash
"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-claude-code-ui/scripts/cli.py regular
"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-claude-code-ui/scripts/cli.py fullscreen
```

每种模式都将 Claude Code UI 的发布 tarball 解包到隔离目录，再通过原生 `pi install` 注册该目录。安装清单、欢迎卡、composer 与可发现主题共同证明加载了目标插件。原生按键和斜杠命令驱动 [行为索引](features/README.md)。模型响应来自离线夹具，文件、Bash 和会话由真实 Pi 执行。

两种模式都验证 Pi 1.11.0 的[宿主边界](../verify-pi-codex-ui/scripts/README.md#pi-host-boundary)。同一进程更改 `keybindings.json` 并运行 `/reload`，检查欢迎卡、宽底栏、折叠思考和工具提示，并用改绑后的按键驱动实际动作。

再按[MCP and Codemode 旅程](../verify-pi-codex-ui/features/remote-tools.md#drive)运行 `claude-code-ui` 的普通、全屏、无色和 `--pending-timeout` 入口。该旅程验证原生 MCP、资源发现、待注册工具的等待与失败恢复、圆角 `/inspect` 和 HTML 导出。与上面的终端旅程串行执行。

运行[共享渲染旅程](../verify-pi-codex-ui/features/rendering.md)的 `claude-code-ui` 入口，核对组件等价性、真实 Bash 截断及恢复后的工具卡。

按 [Working 旅程](../verify-pi-codex-ui/features/working.md#driving-it-with-working-pty)指定 Claude 入口，在两种模式下核对实际加载的主题、速率色和取消后的文件状态。

## Verification self-check

选取旅程和报告前，核对[行为索引](features/README.md)中的入口、结果与副作用。用一个可能出错的操作检验证据，例如改键后重载，分别核对历史提示、实际按键和事件。缺少的证据单列。

## Evidence and cleanup

输出目录在 `.tmp/test-results/claude-code-ui-cli-<mode>-<id>/`。核对 `pack.stdout`、`pack.stderr`、`install.stdout`、`install.stderr`、`journey.json` 内的安装命令与断言、各次启动的 `terminal-*.ansi`、`events.json` 与归档文件。核对每个 Pi 进程的 `stopped`、`groupStopped` 和本次 `scratchRemoved`。报告普通及全屏各自结果，并列出未验证的前置条件。
