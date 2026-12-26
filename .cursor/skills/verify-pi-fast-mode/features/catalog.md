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

## Default route startup

按[驱动说明](../SKILL.md#drive)在两种模式下运行下表六例。隔离配置通过 `settings.json` 选择 `openai-codex/gpt-6.2-sol` 和 `tuiMode`，无自定义 `models.json`。驱动通过 `exec` 启动 Pi，保留真实启动参数，用 PTY 的备用屏切换序列核对实际模式。插件须在 `session_start` 确认当前模型、provider 归属和订阅路由后才能请求目录。

| Case | Expected observations |
| --- | --- |
| `catalog-startup` | 独立安装，直接启动。确认后显示单闪电，首条消息发送一次 `priority`，默认会话目录 `agent/sessions/` 有一条成功回复。 |
| `catalog-startup-combined` | 按 Inline Skills → Fast Mode → Antigravity UI → File Opener 安装，使用 `--no-session`。首条消息成功且无会话文件。核对欢迎区、`/inline-skills status` 和 `/open status`，命令不增加 POST。回复链接挂载另按 [File Opener 旅程](../../verify-pi-file-opener/features/composition.md#host-version-and-mounting)验证。 |
| `catalog-startup-override` | 显式传入与默认值相同的 `--model`。确认后首条消息仍使用 `priority`。 |
| `catalog-startup-offline` | 保持有效的默认路由和合成凭据，启用 `PI_OFFLINE=1`。从启动到执行 `/fast` 再退出，全程零网络尝试、无闪电，显示不可用提示。 |
| `catalog-startup-observed` | 单独在 Fast Mode 前加载[会话观察器](../scripts/startup-observer.ts)，记录宿主向插件派发的 `session_start` 及选定模型，确认目录 GET 晚于该事件。 |
| `catalog-startup-foreign` | 在 Fast Mode 之后加载[同名 provider](../scripts/foreign-provider.ts)，仍使用默认模型和合成 OAuth。启动、执行 `/fast` 和首条消息期间零目录请求、无闪电。命令提示不可用，第三方处理唯一一次 POST，省略 `service_tier`。 |

四种允许加速的回放在 `events.json` 中必须依次出现 `terminal_start`（首次启用括号粘贴）、目录 `fetch`、`catalog_response`、`first_bolt`。仅允许一次目录 GET、零取消。仅观察器场景额外要求 `session_start` 介于终端初始化与 GET 之间，避免给独立及四插件启动引入额外扩展。回放先扣住目录，检查 `pending-catalog` 快照和此前全部 PTY 字节后才放行。对照 `journey.json` 和 `terminal-1.ansi` 确认显示位置与数量。

六例均要求默认偏好文件不存在。检查 `file_write`，隔离目录内只允许宿主模型存储、设置、会话和 jiti 代码缓存写入。回放目录另含随机模型标记，退出后扫描隔离目录中的文件，确认没有留下该标记。写入观察覆盖 Node 常用文件接口，可发现写后删除的额外文件。原生写入、隔离目录外的路径及编码后的载荷需结合其他证据判断。回放不测公网延迟。

## Gotchas

在 `events.json` 核对每次目录 GET、`catalog_response` 的状态码以及是否出现 `catalog_aborted`。慢目录场景各只有一次 GET，且请求完成前未被取消。键入命令到提示或请求被观测的耗时由 PTY 驱动以同一单调时钟测量，重试间隔由传输回放在同一 Pi 进程内测量。对照 `journey.json` 中的按键与完整终端帧，确认自动恢复期间确实没有输入。

离线和 Standard-only 模型仍显示信息级的 `Fast mode is unavailable for this model.`，由[速度选择](selection.md)中的 `offline` 和 `standard-only` 覆盖。
