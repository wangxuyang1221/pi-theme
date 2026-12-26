---
name: verify-pi-fast-mode
description: Verify default Fast, explicit speed selection, provider fallback, and footer layout on stock Pi 1.11.0 and all three UI themes, including Inline Skills request composition. Use after changing fast-mode, the service-tier bridge, or a speed badge layout.
---

# Verify Pi Fast Mode

## Launch

按[测试文档](../../../docs/testing.md)准备锁定的依赖并检查[Python 环境](../verify-pi-codex-ui/scripts/README.md#python-environment)。改动插件或 `shared/ui` 后运行 `pnpm run build`，确保安装包包含当前代码。每个场景通过原生 `pi install` 按指定顺序安装打包后的插件，然后在独立 PTY 启动 Pi。底栏出现模型名后开始驱动。[联合旅程](features/README.md#combined-extensions)还需 `fd` 或 `fdfind`，用于原生文件补全。

## Doctor

```bash
"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-fast-mode/scripts/cli.py --doctor
```

核对宿主和底层适配器均为 `1.11.0`。六个插件的 `filesSha256` 包含发布清单中的入口、运行时、延迟模块、包元数据及主题。安装前驱动对照解包文件逐项核验。

修改文件写入观察器时，运行 `"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-fast-mode/scripts/test_transport.py`。核对两参数只读 `fs.open` 不产生 `file_write`，字符串和数字写标志均能记录目标。

## Drive

```bash
"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-fast-mode/scripts/cli.py
"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-fast-mode/scripts/cli.py --mode fullscreen --case stock
"${PI_PYTHON:-python3}" .cursor/skills/verify-pi-fast-mode/scripts/cli.py --mode both \
  --case catalog-startup --case catalog-startup-combined --case catalog-startup-override \
  --case catalog-startup-offline --case catalog-startup-observed --case catalog-startup-foreign
```

默认跑 `regular` 和 `fullscreen` 两种模式。用 `--mode` 选一种，重复传入 `--case` 可重跑多个场景，场景对应的按键和断言见[功能索引](features/README.md)。退出码 `0` 表示全部选中场景通过。

Codex UI 的两种加载顺序均通过 Pi 1.11.0 的 `/settings` → `Theme` → `light` 验证实时换色。按键路线与查证方法见[底栏徽标](features/footer.md)。

Pi 子进程用隔离的 `HOME`、`PI_CODING_AGENT_DIR`、`XDG_*` 和现场生成的合成 OAuth 凭据。[transport.mjs](scripts/transport.mjs) 在进程内拦截 HTTP，回放模拟目录、SSE 和拒绝响应。它阻断套接字连接与监听，Pi 的认证、provider、命令和绘制仍走真实路径。`offline` 和 `catalog-startup-offline` 要求拦截器完全收不到网络尝试。[默认路由启动旅程](features/catalog.md#default-route-startup)还核对会话启动后才请求目录、确认前无闪电、第三方接管时零目录请求和目录不落盘。

`invalid-settings` 包含文件权限为 `000` 的场景，用普通用户运行以验证 Pi 确实无法读取该配置。

## Evidence

`.tmp/verify-pi-fast-mode/` 中的 `summary-*.json` 汇总各场景。场景目录中的 `journey.json` 记录按键、宽度、彩色单元格、断言和进程退出状态。用 `terminal-*.ansi` 核对瞬时绘制与 SGR，用 `events.json` 核对 HTTP 尝试、请求档位、`hasTier` 和联合场景的 `skillBodies`，用 `agent/fast-mode.json` 和 `sessions/` 核对实际落盘结果。失败时用 `failure.txt` 和最后一帧复查触发点。确认驱动准确后，把失败断言、动作和证据交给实现者。

## Cleanup

[cli.py](scripts/cli.py) 安装和运行所需进程均有退出等待。PTY 正常退出走 `/quit`，异常时清理本次启动的进程组。检查 `journey.json` 的 `scratchRemoved`、`stopped` 和 `groupStopped`，证据目录会保留。回放不启动服务，也不占用端口。

## Verification self-check

选择旅程和报告结论前，逐项比对功能索引、用户入口和允许的副作用。确认每项证据能排除合理的错误结果。例如只检查最终徽章会漏掉短暂误亮，只统计 GET 次数会漏掉会话确认前的请求，只查看退出后的文件会漏掉写后删除。缺证据的项目单列为未验证。
