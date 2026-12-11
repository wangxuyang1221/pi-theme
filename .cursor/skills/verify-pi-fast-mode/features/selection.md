# Speed Selection

## Sub-features

缺少 `fast-mode.json`，或有效配置未包含 `desired` 时，Fast Mode 默认选择 Fast。官方 ChatGPT 订阅模型确认支持 Fast 后，底栏自动显示一枚闪电，前台请求发送 `service_tier: "priority"`。即使账号和模型也支持 Ultrafast，默认仍是 Fast。当前路由不支持加速时，底栏和请求均使用 Standard。

`/fast off` 将 Standard 保存为 `desired: "default"`，新会话和进程重启后继续使用。启动参数 `--service-tier` 只临时覆盖档位，配置文件保持原状。配置损坏、不可读取、格式无效或使用未来版本时，默认退回 Standard。

## How to get to it (user POV)

在 ChatGPT 订阅模型上冷启动 Pi，直接发送一条消息。用 `/fast` 查看菜单，也可输入完整的 `/fast off|fast|ultra|status`。通过 `/model` 切换模型。

## Driving it with the PTY

| Case | 操作与预期 |
| --- | --- |
| `stock` | 在无配置的 Pro 200 Sol 上冷启动，先观察单闪电并发送消息。首条请求为 `priority`，终端在此之前从未绘制双闪电。随后打开菜单，确认三档均可用且 Fast 打勾。四条直达命令各按一次 Enter。执行 `/fast off` 后核对落盘的 `desired: "default"`。当前会话、重启后和 `/new` 后的请求均使用 Standard。 |
| `partial-settings` | 分别用只设快捷键或图标样式的配置冷启动。Astra 和 Sol 的底栏均显示单闪电，首条请求均发送 `priority`，原配置保持不变。 |
| `cli-overrides` | 无配置时用 `--service-tier default` 启动，底栏无闪电、首条请求使用 Standard，配置文件仍不存在。分别用 `priority` 和 `ultrafast` 覆盖与其不同的已存偏好，核对底栏、请求、菜单勾选及文件元数据。去掉参数重启，恢复已存的 Standard。 |
| `invalid-settings` | 分别使用截断 JSON、数组根值、未来版本、未知档位、`null` 档位和不可读文件启动。首条请求、菜单勾选和底栏均为 Standard。对损坏和未来版本的配置尝试选择 Ultrafast，核对原文件保持原状。 |
| `standard-only` | 无配置时用 Standard-only 模型冷启动并发送消息，底栏无闪电、请求使用 Standard。打开 `/fast` 时只显示信息级的不可用提示。 |
| `unsupported-provider`、`non-oauth`、`foreign-provider` | 无配置时依次用自定义 provider、Codex 名下的 API Key 网关和其他插件注册的 Codex provider 冷启动。三者均正常回复，底栏无闪电，POST 请求不含档位字段。 |
| `offline` | 无配置且无快照时离线启动，底栏无闪电。打开 `/fast` 时只显示信息级提示，回放拦截器收到零次 HTTP 请求。 |
| `sticky` | 从菜单选 Ultrafast，切到 Astra 核对 Fast 和实际请求，再切回 Sol。重启使用 Pro 100 目录核对首次绘制和菜单，并确认已存的 Ultrafast 偏好仍在。 |
| `duplicate` | 两份安装中只有一份发出目录请求，终端只出现一条重复安装警告。 |

## Gotchas

菜单与底栏分别使用 `Fast` 和 `fast`。菜单光标从 Standard 开始，用勾选标记判断当前档位。从 `events.json` 核对首次请求，Standard 对应 `hasTier: false`。重启时检查完整 ANSI 输出，以发现目录加载期间短暂出现的双闪电。

Fast Mode 以零运行时依赖发布。跨进程写入通过 Node.js 的 `mkdirSync` 原子创建 `fast-mode.json.lock`，在 `owner.json` 记录 `pid`、`token` 和 `acquiredAt`，并在释放前核对持有者令牌。[持久化单元测试](../../../../extensions/fast-mode/__tests__/policy-and-settings.test.ts)验证进程退出后下一次写入能回收遗留锁，而活动进程持有的新锁会使竞争写入超时。
