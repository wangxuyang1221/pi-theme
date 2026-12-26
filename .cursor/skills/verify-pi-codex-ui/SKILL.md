---
name: verify-pi-codex-ui
description: "Verify codex-ui on stock Pi in regular and fullscreen TUI, print and RPC. Use for changes to the composer, theme, Markdown, Thinking, Working, tools, codemode inspector or execution settings."
---

# Verify Pi codex-ui

此验收以 Codex CLI v0.172.0 的终端样式为参照，在仓库锁定的 Pi 宿主上运行。可从[行为索引](features/README.md)选择受影响的入口。完整验收覆盖原版 Pi 的普通与全屏 TUI、print 和 RPC，各入口使用独立配置与会话。

## Launch

按[终端环境说明](scripts/README.md#python-environment)检查 Python，再按[主题构建说明](scripts/README.md#theme-setup)安装依赖并构建 Codex UI。

```bash
pnpm run build:codex-ui
```

## Doctor

```bash
pnpm exec node .cursor/skills/verify-pi-codex-ui/scripts/verify.mjs doctor
"${PI_PYTHON:-python3}" test-support/terminal/package_health.py extensions/codex-ui
```

核对 Node、pnpm、Pi 版本、构建产物、Python 路径和 pyte。若返回 `lockPresent: true`，读取 `.tmp/verify-pi-codex-ui.lock` 核对正在运行的驱动 PID，等待它退出。失败后重新 doctor，检查本次错误和清理结果，再从新进程重试。CLI 驱动在安装及每次启动前检查包入口，headless 驱动检查验证锁。两者都会将 preflight 输出保存到证据目录。

## Drive

以下四个 case 依次覆盖 codemode 普通与全屏、流式 Thinking、工具状态。串行执行，分别检查退出码并记录 evidence 路径。

```bash
pnpm exec node .cursor/skills/verify-pi-codex-ui/scripts/verify.mjs run codex-ui
pnpm exec node .cursor/skills/verify-pi-codex-ui/scripts/verify.mjs run codex-ui-fullscreen
pnpm exec node .cursor/skills/verify-pi-codex-ui/scripts/verify.mjs run thinking
pnpm exec node .cursor/skills/verify-pi-codex-ui/scripts/verify.mjs run tool-status
```

- [CLI 和 headless 旅程](scripts/README.md#run)验证真实编辑、配置拒绝与恢复、会话切换、模型上下文、缓存压力，以及 print/RPC 的文件与图片副作用。
- [Pi compatibility 旅程](scripts/README.md#pi-compatibility)验证 Pi 1.6 起支持的非视觉模型图片提示、diff 文字色、全屏滚动条配色与 `/copy` 回退规则，并核对真实 Bash 截断、保存失败提示和恢复后的文件。
- 三套主题的独立安装包在 Pi 1.11.0 上共用[宿主边界旅程](scripts/README.md#pi-host-boundary)，覆盖配置目录、恢复协议、上下文估算、Alt+Enter、改键告警和无 Radius 覆盖层的首启输入。Codex 使用两个模式的 `--pi-compat` 入口。
- [Working 旅程](features/working.md)通过普通和全屏 CLI 驱动真实工具、取消、输入等待、重试及自动压缩，核对 `• Working` 行的亮度变化及 12 列页脚速率槽。
- [共享渲染旅程](features/rendering.md)比较流式和新建组件的输出，并在普通及全屏终端验证真实 Bash 截断、草稿编辑、缩放和会话恢复。
- [MCP and Codemode 旅程](features/remote-tools.md)使用 Pi 1.11.0 的原生 MCP 和 QuickJS，在普通与全屏 TUI 检查直接调用、资源发现、待注册工具的等待与失败恢复、分支上的 `/inspect` 与 HTML 导出。三个主题分别运行普通、全屏、无色和 `--pending-timeout` 入口。
- [JSON recipe](RECIPES.md)提供 F3 展开、原生 codemode 工具、文件写入和 inspector 标签页的独立旅程。交互补验使用 `pnpm exec node .cursor/skills/verify-pi-codex-ui/scripts/verify.mjs tui codex-ui`，退出输入 `/quit`。默认离线模型只提供固定回复和 `WRITE_PROOF` 工具场景。特定工具调用、历史或故障需要相应的 recipe 或专用驱动。

## Verification self-check

选择旅程和报告前，核对[行为索引](features/README.md)是否覆盖每个受影响的入口、结果与副作用。再检查证据能否排除错误结果，例如按键后只有旧帧、工具标题成功却没有落盘。补测一个脚本外的合理失败路径，缺少的证据单列。

## Evidence

记录每个入口的 case、命令、按键、动作前后画面，以及文件或 session 的变化。动态 UI 在结束事件后另等一帧，核对 spinner、速率或标题是否复位。物理终端、剪贴板和文件写入期间按 Esc 的证明边界见 [CLI 驱动说明](scripts/README.md)。

`verify.mjs` 将 stdout/stderr、summary 和归档文件存入 `.tmp/test-results/verify-<case>-<id>/`。交互和 recipe 还保存 `terminal.ansi` 与 `journey.json`。核对 recipe 各动作的断言和截图后再给出结论。`cli.py` 和 `headless.py` 输出各自的 evidence 路径。按[证据规则](features/README.md#proof-rules)逐项报告。

## Cleanup

核对 `summary.json` 的 `cleanup: removed`、启动的进程组已退出、scratch 已删除且证据仍在。其他驱动使用[各自的清理字段](scripts/README.md#evidence-and-cleanup)。中断或失败时用本次 summary/owners 的 PID 和命令核对进程身份，回收本次进程；进程归属或归档尚未核实时保留 scratch 和锁。

## Helpers

运行 harness 自身回归：

```bash
pnpm exec node --test .cursor/skills/verify-pi-codex-ui/scripts/*.test.mjs
"${PI_PYTHON:-python3}" -m unittest discover -s test-support/fixtures/working -p "test_*.py"
"${PI_PYTHON:-python3}" -m unittest discover -s .cursor/skills/verify-pi-codex-ui/scripts -p 'test_*.py'
"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-codex-ui/scripts/interrupt-regression.py
```

需要为单个进程保存只读 preflight 时，先创建本次 evidence 目录，再运行 `"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-codex-ui/scripts/health.py "$PWD" <evidence-dir> <unique-label>`。
