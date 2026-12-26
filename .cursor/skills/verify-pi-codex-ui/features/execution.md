# Execution settings and fail-closed configuration

## Sub-features

- `ui-shell-prefix`：继承 shellCommandPrefix。
- `ui-shell-path`：继承 shellPath。
- `ui-image-resize`：继承图片 autoResize。
- `ui-project-trust`：未信任项目配置不读取。
- `ui-settings-error`：配置损坏时 read/bash 拒绝执行。
- `ui-settings-reload`：修复后 reload 更新快照。
- `ui-headless`：print/RPC 也应用工具覆盖。
- `ui-pi-host` 覆盖 Pi 1.11.0 配置目录优先级、恢复报文、模型配置与改键告警、无 Radius 覆盖层的首启输入、用户 Bash 上下文和跟进输入；记录删除键改绑、以连字符开头的文件补全、引用列表配色、会话树回填与合成用量重绘。运行[两个 compatibility 入口](../scripts/README.md#pi-host-boundary)。

## How to get to it (user POV)

在 `settings.json` 配置 `shellCommandPrefix`、`shellPath` 或 `images.autoResize`，通过 Read/Bash 与 `/reload` 核对设置生效。编辑器输入以 `!` 开头的命令时，保留命令中的感叹号并显示 Shell mode。速率占用页脚右侧时，Shell mode 移至独立一行。

## Drive

1. 按 [正式旅程](../scripts/README.md#run) 运行 `cli.py regular/fullscreen` 和 `headless.py`。CLI 实际验证 shell prefix/path、全局错误快照、可信项目语法错误/不可读、修复未 reload 仍拒绝和 reload 后恢复，以及可信启动切换不信任后排除项目配置。print/json 与 RPC 分别验证正常图片 resize 的字节尺寸、真实 Bash 文件，以及全局/可信项目配置损坏和不可读时 read/bash 失败且无文件或图片副作用。
2. 修复配置后重启 headless 进程，重新检查文件与图片。另用 `execution-settings.test.ts` 核对 cwd、信任状态对快照的影响和 SDK 显式指定的 `getExecutionOptions`、`toolFactories`。

```bash
pnpm test extensions/codex-ui/__tests__/execution-settings.test.ts extensions/codex-ui/__tests__/tools.test.ts
```
