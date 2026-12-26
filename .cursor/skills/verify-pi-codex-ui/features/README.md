# codex-ui verification map

此目录列出 codex-ui 在 Pi 中对齐 Codex CLI v0.172.0 的可见行为，以及 Pi 特有的宿主和工具入口。先执行 [skill](../SKILL.md) 的 Launch 与 Doctor。所有 case 使用隔离状态，恢复旅程需在同一次实例中保留其 session。

## Proof rules

- [CLI/headless 驱动](../scripts/README.md#run)列出各 ID 的自动断言与人工边界。普通与全屏分别验证。工具和会话变更须核对实际文件或历史，固定画面仅能证明显示。
- 每个 ID 标明 `passed`、`failed`、`blocked` 或 `unverified`。列出入口、动作、结果和证据路径。缺少种子、认证、终端能力或历史时记录实际尝试和缺失条件。
- 按[清理说明](../scripts/README.md#evidence-and-cleanup)核对进程与证据。失败后重新预检，用新目录重跑。

## Features

- [Composer, footer and theme](layout.md)：包含 `ui-header`, `ui-composer`, `ui-status`, `ui-theme`, `ui-output-padding`, `ui-fullscreen-scrollbar`, `ui-resize`, `ui-user-markdown`, `ui-reply-markdown`, `ui-copy-fallback`。
- [Working and lifecycle](working.md)：包含 `ui-working` 与 `ui-receive-rate` 的暖机量、流式速率、工具启动复位、取消、重试、会话替换和退出。
- [Shared rendering](rendering.md) 比较更新中的组件与新建组件的画面，核对真实流式工具和恢复会话中的渲染。
- [Thinking and terminal activity](thinking.md)：包含 `ui-thinking-stream`, `ui-thinking-collapse`, `ui-thinking-resume`, `ui-title`, `ui-title-stop`.
- [Read, Bash, Edit and Write display](tools.md)：包含 `ui-tool-rendering`, `ui-read-group`, `ui-read-image-warning`, `ui-bash-preview`, `ui-expand`, `ui-write-added`, `ui-write-edited`, `ui-diff`, `ui-error`, `ui-interrupted`。
- [MCP, discovery and export](remote-tools.md) 覆盖三套主题的直接 MCP、资源与工具发现、嵌套调用、待注册工具的等待、失败恢复、取消和 `--pending-timeout` 超时、`/inspect` 样式与 HTML 导出。
- [Codemode tree and inspector](codemode.md)：包含 `ui-codemode-order`, `ui-codemode-failure`, `ui-inspect-tabs`, `ui-inspect-scroll`, `ui-codemode-cache`, `ui-codemode-resume`.
- [Execution settings and fail-closed configuration](execution.md)：包含 `ui-shell-prefix`, `ui-shell-path`, `ui-image-resize`, `ui-project-trust`, `ui-settings-error`, `ui-settings-reload`, `ui-headless`, `ui-pi-host`.
