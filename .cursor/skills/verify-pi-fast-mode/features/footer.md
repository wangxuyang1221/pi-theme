# Speed Badge

## Sub-features

加速档位在底栏显示单或双闪电，Standard 恢复原布局。Claude 底栏在空间紧张时保留首行提示，并将完整徽章排到第二行。

## How to get to it (user POV)

在原版 Pi 或任一主题里切换 `/fast fast`、`/fast ultra`、`/fast off`。缩小终端可观察布局变化。Claude 可在编辑器输入 `!` 查看 Bash 提示。Pi 1.10.0 的换色入口是 `/settings` → `Theme` → `light`。

## Driving it with the PTY

运行每个主题的两种加载顺序。未配置速度的冷启动应自动显示一枚闪电。切换 Ultrafast 和 Standard 后，对照 140、48、36 列的帧，检查闪电数量、位置和窄屏下的模型行。`nocolor` 从原版底栏字节流和终端单元格验证 `NO_COLOR=1`。

在 `codex-theme-first` 和 `codex-fast-first` 中，以 140 列的 Ultrafast 底栏为起点。提交 `/settings`，输入 `Theme` 筛选设置并按 Enter，移动到 `light` 后按 Enter，再按 Esc 关闭设置。核对 `agent/settings.json` 保存了 `"theme": "light"`，底栏仍只有一个 Ultrafast 徽标，且两枚闪电都已换色。

## Gotchas

在 `journey.json` 中比较 `width-140` 与 `theme-swapped-footer` 的单元格前景色，并用 `events.json` 核对换色期间没有模型 POST。Stock Pi 的界面渲染器会给每一行追加同样的重置序列，验收 `NO_COLOR` 时在原始字节中扣除这个行尾序列。
