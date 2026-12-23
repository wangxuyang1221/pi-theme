# Configuration command

`/inline-skills` 命令在会话内调整显示方式：`style fg|chip|none`、`bar on|off`、`cjk on|off`、`status`。`NO_COLOR=1` 时着色不添加任何 SGR；窄终端下 bar 自动收缩或隐藏。

## Sub-features

| Feature ID | Required observations |
| --- | --- |
| `inline-config` | `/inline-skills status` 显示 `inline-skills v0.1.0 \| style=fg bar=true cjk=true \| skills=4`。`style chip` 让提及单元格获得非默认背景，紧随其后的单元格背景与提及前相同；`style none` 使提及与普通草稿同色；`bar off` 隐藏 `skills:` 行；`cjk off` 时逐字输入 `先用$lo` 不弹出菜单，`cjk on` 恢复。40 列时 bar 收缩为 `2 skills` 且草稿仍着色，20 列时 bar 消失。`nocolor` case 在 `NO_COLOR=1` 下分别以 `fg`、`chip` 输入 `无色 $log-analyzer 后缀`，提及单元格的 fg/bg/bold/reverse 与“后缀”完全一致，文字 bar 仍为 `skills: log-analyzer`。 |

## How to get to it (user POV)

在输入框提交 `/inline-skills <sub> <value>`；用 `NO_COLOR=1 pi` 启动；拖窄终端窗口。

## Driving it with PTY

```bash
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-inline-skills/scripts/verify.py --case stock --case nocolor --mode regular
```

驱动通过 `PtyJourney.command` 提交命令，`resize()` 发送 `TIOCSWINSZ` 与 `SIGWINCH` 改变终端宽度。子进程只继承父 shell 的 `PATH`、`LANG`、`LC_ALL`、`TZ`。`nocolor` case 和两个 [Antigravity 组合](theme-bridge.md#antigravity)的第三次启动显式设置 `NO_COLOR=1`，后者还会在第二次启动移除 `COLORTERM` 以验证 256 色。

## Gotchas

- 样式设置只存在于当前进程内存中，重启后回到默认 `fg`/`bar on`/`cjk on`。
- `cjk off` 只关闭汉字后的自动触发；空格后的 `$` 仍由宿主的触发字符打开菜单。
