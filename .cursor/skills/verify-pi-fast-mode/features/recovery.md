# Same-turn Recovery

## Sub-features

生成前遇到明确的档位拒绝，当前请求以更低档位重试，菜单和底栏跟随该会话确认的上限。

## How to get to it (user POV)

选择 Ultrafast 后发送普通消息。收到回复后，通过 `/fast` 查看可选档位。

## Driving it with the PTY

运行 `fallback`。核对 `events.json` 中 `ultrafast` 的 `400` 后紧接 `priority` 的 `200`，会话中只有一条成功的助手消息，底栏为 Fast，且整个回复期间的 ANSI 输出没有绘制拒绝信息。

## Gotchas

`400` 夹具设置 `param: "service_tier"` 和 `code: "unsupported_value"`，用于覆盖生成前拒绝。适配器走 SSE，POST 使用原生 zstd 请求体。
