---
name: verify-pi-file-opener
description: Verify local file references, editor routing, click and selection safety, and the /open picker on stock Pi 1.11.0 and all three UI themes. Use after changing File Opener, assistant Markdown rendering, or fullscreen URL handling.
---

# Verify Pi File Opener

先读[功能索引](features/README.md)，按受影响的入口阅读并运行对应旅程。完整验收运行全部场景。普通屏、全屏和键盘分别取证。

## Launch

按[测试说明](../../../docs/testing.md)准备锁定的 Node、pnpm 和带 `pyte==0.8.2` 的 `codex-py312`。在 macOS 或 Linux 仓库根目录执行 `pnpm run check`，待构建结束再启动旅程。Pi 是短生命周期进程，每个旅程从新的隔离数据目录开始，重启只复用该旅程的配置和会话。`cwd` 场景需要支持 `-C` 的 `/usr/bin/env`。

[驱动](scripts/cli.py)用 `pnpm pack` 打包已构建的入口，解包后按顺序运行原生 `pi install`。核对包内容、主题和注册的命令。每例使用独立的 HOME、agent、XDG、工作区、临时目录及会话。通过 [PtyJourney](../../../test-support/terminal/pty_journey.py) 调用 [host_first_run](../../../test-support/terminal/host_first_run.py) 预置宿主首启设置。看到 `themes` 事件、对应 PID 的 `ready` 记录和 `faux-1` 底栏才开始操作。

## Doctor

```bash
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-file-opener/scripts/cli.py --doctor
```

只读核对 Pi 四包版本、插件清单、无主题声明，以及发布清单中入口、运行时、延迟模块、包元数据和主题的 SHA-256。启动器自检用不存在的可执行路径，要求三次模拟请求全部出现且 `probe` 为 `passed`。安装和各次启动前复核哈希。失败时先重跑 doctor，确认环境、构建和按键，再从新目录重跑失败场景。不得绕过记录器。

## Drive

```bash
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-file-opener/scripts/cli.py --mode both --case stock --case codex-theme-first --keep-evidence
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-file-opener/scripts/cli.py --mode both --case boundaries --case references --case picker --case editors
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-file-opener/scripts/cli.py
```

`--mode` 接受 `regular`、`fullscreen`、`both`。可重复传入 `--case`，省略或传 `all` 跑全部。退出码 0 表示选中的自动断言通过。每次还要探查一个脚本外的合理失败路径，例如在链接点按后立刻切换配置、对同一列换靶或快速切换会话。

第二条命令覆盖[含空格的行内路径](features/references.md)、[键盘选择](features/picker.md)、[零配置 RTF](features/editors.md)和[可执行文件边界](features/boundaries.md)。核对完整文件名和两个拆分文件同时存在时的唯一目标。对照系统关联与 Cursor，带执行位的文件两者都拒绝，0644 的脚本源码仅允许通过明确指定的编辑器打开。

Pi 的模型由 [faux provider](../../../test-support/terminal/model-provider.ts) 离线回复，读取、写入、选择器、鼠标和渲染走实际宿主。安装及运行都由 Node `--no-addons --import` 加载[启动记录器](scripts/launcher-spy.mjs)。它记录并模拟所有异步 `spawn`，阻止其他子进程入口和套接字连接、监听，仅放行宿主固定的 `fd`、`fdfind`、`rg` 同步版本探测。原生剪贴板模块不可用，模拟剪贴板命令不接触系统，OSC 52 留在 PTY 中。无需账号、网络、编辑器或桌面服务。

## Evidence

默认只打印结果并清理证据。使用 `--keep-evidence` 时，按末尾输出的路径进入 `.scratch/file-opener/work/verifier/pty-*/.tmp/test-results/<case>-<mode>-<ns>/`。

- `journey.json` 给出按键、断言、命名帧、样式、下划线和链接单元格。坐标从 0 开始。按 `process` 和 `rawOffset` 对照 `terminal-<n>.ansi`，核实 OSC 8 目标和 OSC 52 内容。不要把 ANSI 原文直接输出到使用中的终端。
- `launches.jsonl` 记录时间、进程、程序、参数和 shell 选项。按顺序检查每次动作产生的新增调用。负例须等过 501 ms。对照 `events.json` 的完整请求、`sessions/`、`agent/` 和 `workspace/`。实时事件只能由 [read_records](../../../test-support/terminal/live_event_records.py) 读取，退出后用 `final=True`。
- `doctor-*.json`、打包安装输出和 `failure.txt` 供归因。崩溃另看 `agent/crashes.json`。报告失败时附构建哈希、模式、操作、预期、实测和证据目录。
- 用 `pnpm test extensions/file-opener/__tests__` 补查平台、缓存、精度和时序契约。观察外观要用 xterm.js 回放并审阅截图，观察动效要录制并回看。自动断言覆盖终端数据，无法证明终端实际响应 Cmd/Ctrl、系统应用选择、真实编辑器落点或所有平台行为。

## Verification self-check

选取旅程和汇报结论前各问一次。

1. **Feature map**　功能图是否覆盖用户关心的全部入口、预期结果和必须避免的副作用？核对现有承诺、默认行为、降级路径与各主题。
2. **Verification methods**　证据能否排除看似成功的错误？例如同文件两个位置必须分别点按，双击必须同时验证复制内容和零启动。区分原生工具链接与助手链接。

任何缺失的入口或证据均单列为未验证，能修复驱动时先修复再重跑。产品失败须保留原标准并交给实现者。

## Cleanup

正常退出走 `/quit`，异常由共享驱动终止本例创建的进程组。核对每个进程的 `stopped`、`groupStopped` 和旅程的 `scratchRemoved`。保留证据时只删除确认已完成的本轮 `pty-*` 目录，不清空共享的验收目录。
