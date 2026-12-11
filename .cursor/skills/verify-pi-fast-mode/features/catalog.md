# Catalog Availability

## Sub-features

Fast Mode 在同一 Pi 进程和工作目录中跨 `/new` 复用速度目录，`/reload` 后重新获取。冷启动时，慢目录允许 `/fast` 等待，并为前台消息保留约 2 秒的等待时间。遇到 HTTP 503，主动运行 `/fast` 可以立即重试，空闲时也会按退避时间自动恢复。

## How to get to it (user POV)

选中 Ultrafast 后执行 `/new`，观察底栏并打开 `/fast`。冷启动时保留 Ultrafast 偏好，立即打开 `/fast` 或发消息。目录仍在加载时，菜单会先显示检查提示，消息则可能以 Standard 发出。遇到临时故障时，用户可运行 `/fast` 重试，也可以等待底栏自动恢复。

## Driving it with the PTY

| Case | 操作与预期 |
| --- | --- |
| `catalog-lifecycle` | 设置 Ultrafast 并发消息。在同一进程执行 `/new`，新会话提示出现时底栏已有双闪电，菜单仍选中 Ultrafast，下一条消息也发送 `ultrafast`，累计只有一次目录 GET。执行 `/reload` 后，底栏清除双闪电并在第二次目录 GET 返回后恢复。 |
| `catalog-slow-picker` | 目录延迟 3.5 秒。提交 `/fast`，约 1.5 秒后看到 `Checking Fast mode availability…`。同一次 GET 返回后打开速度菜单并点亮底栏。 |
| `catalog-slow-turn` | 目录延迟 3.5 秒。第一条消息约 2 秒后以 Standard 发出（`tier: null`）。同一次 GET 随后完成，底栏自动显示双闪电，下一条消息发送 `ultrafast`。 |
| `catalog-retry-success` | 冷启动收到 503 后立即提交 `/fast`。第二次 GET 在 15 秒退避结束前发出，收到 200 后打开菜单并显示双闪电。 |
| `catalog-retry-failure` | 两次 GET 都返回 503。第二次失败后显示 `Warning: Couldn't check Fast mode availability. Try again in a moment.`，保留原有 `fast-mode.json`。 |
| `catalog-auto-recovery` | 两次 GET 返回 503，第三次返回 200。保持终端无输入，在约 15 秒和 30 秒的两次退避后看到双闪电自动出现。 |

## Gotchas

在 `events.json` 核对每次目录 GET、`catalog_response` 的状态码以及是否出现 `catalog_aborted`。慢目录场景各只有一次 GET，且请求完成前未被取消。键入命令到提示或请求被观测的耗时由 PTY 驱动以同一单调时钟测量，重试间隔由传输回放在同一 Pi 进程内测量。对照 `journey.json` 中的按键与完整终端帧，确认自动恢复期间确实没有输入。

离线和 Standard-only 模型仍显示信息级的 `Fast mode is unavailable for this model.`，由[速度选择](selection.md)中的 `offline` 和 `standard-only` 覆盖。
