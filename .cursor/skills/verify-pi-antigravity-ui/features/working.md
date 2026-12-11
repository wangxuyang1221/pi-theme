# Working

## Sub-features

任务开始后，输入区上方显示从左往右移动的蓝色跑马灯、计时、token 和实测速率。等待工具时清除上一阶段的速率，任务结束时隐藏 Working。真实 Esc 停止正在执行的 Bash，并阻止其晚到的文件写入。

## How to get to it (user POV)

发起一个有流式回复的请求，在输入区上方查看 Working。缩窄终端可观察轨道由 12 格变为 6 格，再收起轨道。运行期间可切换渲染模式或按 Esc 中止任务。

## Driving it with the PTY

构建后串行运行以下命令，证据目录须尚未存在。

```bash
conda run --no-capture-output -n codex-py312 python scripts/working-pty.py .tmp/test-results/working-antigravity-regular --mode regular --extension extensions/antigravity-ui/dist/index.js
conda run --no-capture-output -n codex-py312 python scripts/working-pty.py .tmp/test-results/working-antigravity-fullscreen --mode fullscreen --extension extensions/antigravity-ui/dist/index.js
```

核对 `screens.json` 的终端帧、`events.jsonl` 的 Pi 事件及 `summary.json`。进程组为空后，运行时目录应已清理。

## Gotchas

此旅程从 dist 启动插件，发布包安装由 [Terminal journey](terminal.md) 验证。重跑时为证据目录选新名称。无色跑马灯由[远程工具无色入口](../../verify-pi-codex-ui/features/remote-tools.md#drive)验证。低动效跑马灯需要在 `REDUCED_MOTION=1` 下单独验证。
