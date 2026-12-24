---
name: verify-pi-fast-mode
description: Verify default Fast, explicit speed selection, provider fallback, and footer layout on stock Pi 1.11.0 and all three UI themes, including Inline Skills request composition. Use after changing fast-mode, the service-tier bridge, or a speed badge layout.
---

# Verify Pi Fast Mode

## Launch

按[测试文档](../../../docs/testing.md)准备锁定的依赖、`codex-py312` 和 `pyte`。改动插件或 `shared/ui` 后运行 `pnpm run build`，确保安装包包含当前代码。每个场景通过原生 `pi install` 按指定顺序安装打包后的插件，然后在独立 PTY 启动 Pi。底栏出现模型名后开始驱动。[联合旅程](features/README.md#combined-extensions)还需 `fd` 或 `fdfind`，用于原生文件补全。

## Doctor

```bash
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-fast-mode/scripts/cli.py --doctor
```

核对宿主和底层适配器均为 `1.11.0`、插件入口与主题文件存在，以及构建产物哈希与该轮证据一致。

## Drive

```bash
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-fast-mode/scripts/cli.py
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-fast-mode/scripts/cli.py --mode fullscreen --case stock
```

默认跑 `regular` 和 `fullscreen` 两种模式。用 `--mode` 选一种，重复传入 `--case` 可重跑多个场景，场景对应的按键和断言见[功能索引](features/README.md)。退出码 `0` 表示全部选中场景通过。

Codex UI 的两种加载顺序均通过 Pi 1.11.0 的 `/settings` → `Theme` → `light` 验证实时换色。按键路线与查证方法见[底栏徽标](features/footer.md)。

Pi 子进程用隔离的 `HOME`、`PI_CODING_AGENT_DIR`、`XDG_*` 和现场生成的合成 OAuth 凭据。[transport.mjs](scripts/transport.mjs) 在进程内拦截 HTTP，回放模拟目录、SSE 和拒绝响应。它阻断套接字连接与监听，Pi 的认证、provider、命令和绘制仍走真实路径。`offline` 场景还要求拦截器完全收不到网络尝试。

`invalid-settings` 包含文件权限为 `000` 的场景，用普通用户运行以验证 Pi 确实无法读取该配置。

## Evidence

`.tmp/verify-pi-fast-mode/` 中的 `summary-*.json` 汇总各场景。场景目录中的 `journey.json` 记录按键、宽度、彩色单元格、断言和进程退出状态。用 `terminal-*.ansi` 核对瞬时绘制与 SGR，用 `events.json` 核对 HTTP 尝试、请求档位、`hasTier` 和联合场景的 `skillBodies`，用 `agent/fast-mode.json` 和 `sessions/` 核对实际落盘结果。失败时用 `failure.txt` 和最后一帧复查触发点。确认驱动准确后，把失败断言、动作和证据交给实现者。

## Cleanup

[cli.py](scripts/cli.py) 安装和运行所需进程均有退出等待。PTY 正常退出走 `/quit`，异常时清理本次启动的进程组。检查 `journey.json` 的 `scratchRemoved`、`stopped` 和 `groupStopped`，证据目录会保留。回放不启动服务，也不占用端口。
