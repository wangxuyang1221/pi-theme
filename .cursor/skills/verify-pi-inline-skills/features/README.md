# Feature map

本目录记录 inline-skills 面向用户的承诺。每个文件列出 feature ID、用户入口、驱动方式与易错点；[verify.py](../scripts/verify.py) 中的每条断言都带有对应的 feature ID，结果写入证据目录的 `journey.json`。

| Feature | Feature IDs | Cases |
| --- | --- | --- |
| [Composer and autocomplete](composer.md) | `inline-autocomplete`、`inline-composer`、`inline-cjk`、`inline-false-positive` | `stock`、主题组合的草稿样式、[Antigravity 菜单和中文触发](theme-bridge.md#antigravity) |
| [Runtime injection](runtime.md) | `inline-runtime` | `stock`、`duplicate`、六个主题组合 |
| [Transcript and card](transcript.md) | `inline-transcript` | `stock`、六个主题组合 |
| [Configuration command](configuration.md) | `inline-config` | `stock`、`nocolor`、[Antigravity 样式切换](theme-bridge.md#antigravity) |
| [Theme bridge and duplicates](theme-bridge.md) | `inline-theme-bridge`、`inline-duplicate`、`inline-lifecycle` | `codex-theme-first`、`codex-inline-first`、`claude-theme-first`、`claude-inline-first`、`antigravity-theme-first`、`antigravity-inline-first`、`duplicate`、`stock` |

所有 case 默认在普通（regular）与全屏（fullscreen）两种 TUI 模式各跑一次，运行方式见 [Drive](../SKILL.md#drive)。[Antigravity 组合](theme-bridge.md#antigravity)在两种加载顺序下覆盖 Prism Thread、三种颜色模式和异常技能状态。只安装主题时运行[独立终端旅程](../../verify-pi-antigravity-ui/features/terminal.md)。
