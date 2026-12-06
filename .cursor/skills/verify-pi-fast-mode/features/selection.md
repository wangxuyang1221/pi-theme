# Speed Selection

## Sub-features

菜单和补全跟随当前模型和账号。持久化的速度偏好跨模型保留，进程级 `--service-tier` 可临时覆盖。

## How to get to it (user POV)

在 ChatGPT 订阅模型上输入 `/fast` 或完整的 `/fast off|fast|ultra|status`。通过 `/model` 切换模型。

## Driving it with the PTY

用 `stock` 验证三档菜单里的勾选、四条直达命令各按一次 Enter、Standard-only 模型的提示以及临时覆盖前后的配置文件。`sticky` 从菜单选 Ultrafast，切到 Astra 核对 Fast 和实际请求，再切回 Sol，重启使用 Pro 100 目录核对首次绘制。`offline` 比对冷启动日志，`duplicate` 核对两份安装只发一次目录请求和一条警告。

## Gotchas

菜单与底栏分别使用 `Fast` 和 `fast`。重启检查完整 ANSI 输出，目录返回稍有延迟时也能发现短暂闪现的双闪电。

Fast Mode 以零运行时依赖发布。跨进程写入通过 Node.js 的 `mkdirSync` 原子创建 `fast-mode.json.lock`，在 `owner.json` 记录 `pid`、`token` 和 `acquiredAt`，并在释放前核对持有者令牌。[持久化单元测试](../../../../extensions/fast-mode/__tests__/policy-and-settings.test.ts)验证进程退出后下一次写入能回收遗留锁，而活动进程持有的新锁会使竞争写入超时。
