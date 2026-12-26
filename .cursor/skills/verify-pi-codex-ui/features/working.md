# Working and lifecycle

提交任务后，输入框上方显示 `• Working (0s • esc to interrupt)`。粗体项目符号变换亮度，亮带周期性扫过标签。工具、输入等待、重试与自动压缩期间计时继续，宿主发出 `agent_settled` 后收起该行并释放页脚的速率槽。

## Sub-features

- `working-stream`：首包建立基线，显示 `≈… tok`（不足 1 时为 `≈<1 tok`）。至少两个到达桶且跨度达到 240 ms 后，显示 `≈… t/s`。连续 2000 ms 没有新内容或当前响应结束时显示 `-- t/s`。活跃值使用主题的 `muted` 色，占位符使用 `dim` 色。
- `working-tool`：真实 shell 工具启动时速率已复位，工具执行和输入等待期间 Working 动画与计时继续，footer 后续状态行保留。
- `working-cancel`：Esc 实际取消工具，settled 后清除动态 UI，不产生迟到文件。
- `working-recovery`：429 retry、overflow 自动压缩、最终错误各按宿主边界结束。
- `working-replacement`：模式/new/reload/quit 不复活旧任务或 timer。

夹具使用真彩色并启用动画。256 色终端用实心与空心项目符号交替表示活动。启用减少动态效果时省去项目符号，保留静态标签和计时。

默认 `app.interrupt` 在宽屏显示 `esc to interrupt`。真实重载后将键改为 F4，核对提示、按键产生的取消事件及状态清除；随后解除绑定，确认 Working 只显示耗时且请求能正常结束。

## How to get to it (user POV)

加载正式 codex-ui，提交 prompt 即出现 Working。对话框中输入，运行中 Esc 取消，`/settings` → `TUI mode` 切换，`/new` 新会话，reload 后再提交，最后 `/quit`。验证中 F7/F8 打开公开 UI overlay/input，F9 切换主题；这些是夹具快捷键，不是产品新增按键。

## Driving it with working-pty

`working-provider.ts` 只替代远程模型和摘要，shell、AgentSession 均真实。

```bash
mkdir -p "$PWD/.tmp"
RUN="$(mktemp -d "$PWD/.tmp/verify-working-XXXXXX")"
"${PI_PYTHON:-python3}" scripts/working-pty.py "$RUN/regular" --mode regular
"${PI_PYTHON:-python3}" scripts/working-pty.py "$RUN/fullscreen" --mode fullscreen
```

两种模式均可追加 `--extension extensions/claude-code-ui/dist/index.js` 验收 Claude。核对归档配置、唯一主题文件和速率色均来自 `claude-code.json`，活跃色为 `#a4a4ae`，占位色为 `#82828c`。在本夹具的 40 和 32 列画面中，页脚应保留左侧思考等级，12 列时该文字按宽度省略。

验证发布包时，两个命令均追加 `--cli "$CONSUMER/node_modules/.bin/pi" --extension "$CONSUMER/node_modules/codex-ui/dist/index.js"`，其中 `CONSUMER` 是安装了本次 tarball 和固定 Pi 版本的目录。驱动按[插件清单](../../../../config/plugins.json)从仓库复制目标主题，另在 consumer 中校验打包主题的内容和发现结果。

- **提交与编辑。** 提交 `Generate visible thinking and text` 后，驱动从多个完整同步帧读取相同位置的项目符号和七个标签字符，检查亮度变化与逐字符渐变。切换主题后再次采样。输入草稿并在中间插入 `X`，核对 editor 事件。依次缩放到 100、40、32、12 列并恢复到 120 列。窄屏对 Working 行使用末端省略号。12 列时 Codex 的速率值仍右对齐，最后一列为空，例如 `   ≈134 t/s `。
- **中文接收速率。** 提交 `Run the shell tool`。工具调用前同一响应先发送中文正文，每个整包 500 个汉字。首包显示 `≈400 tok`；第二包到达时，用新增的 400 tokens 除以两次公开正文事件的实测间隔（秒），核对首个 `≈… t/s`（允许 5% 的计时与取整偏差）。在 `screens.json` 查看 `tool-warmup` 和 `tool-stream-rate`，后者含间隔与期望速率。
- **工具执行。** 驱动观察到 `tool_execution_start` 后即检查 footer，给终端 650 ms 呈现 `dim` 色的 `-- t/s`。查看 `tool-start-rate` 画面及观测延迟。工具结束前继续采样 spinner，检查占位符仍在。真实 shell 写入的 `artifacts/workspace/tool-proof.txt` 必须为 `TOOL-FINISHED`。
- **取消运行中的命令。** 提交 `Cancel the running tool • Working (99s) -- t/s`，先观察对应 Bash 调用的 `CANCEL-TOOL-ENTERED` 事件，再发送 Esc。工具以取消结束，`agent_settled` 报告 `aborted: true`。下一张合格画面里，用户正文仍显示伪 spinner 和速率，输入框上方的 Working 行与 footer 的速率已清空。`artifacts/workspace/should-not-exist.txt` 不存在。
- **重试与压缩。** 429 第一次响应触发真实 retry，第二次请求 attempt=2；overflow 事件为 `reason=overflow, willRetry=true`，存在 session_compact。等待期间动画继续，最终 settled 后隐藏。非 retry 错误也结束动态 UI。
- **切换会话与退出。** 两次设置页切换读回实际 settings，active Working 持续。`/new` 的启动事件指向新 session，reload 的启动事件指向同一个 session。两次都用新的 idle 画面验证清理，再提交新任务并验证出现和清除 Working。`/quit` 触发 shutdown 并返回退出码 0，保留 session/settings 副本，按 Cleanup 核对进程组、监听与保留的 artifacts。

### Presentation evidence

从输入框和夹具的 footer 状态行定位 Working 行和速率行。全屏状态行在视口最底部，普通模式下方可有空行。输入对话框用其边框定位上方的 Working 行。活跃速率需出现在首行右侧并符合位置、宽度和颜色要求。进入 idle 后，footer 首行任意位置残留的速率或 token 数都会使校验失败。

夹具把每条 `events.jsonl` 记录的序号写入同一条 PTY 输出流。开始、取消、结束、新会话和 reload 的证据保存在 `screens.json`，包含动作前的 PTY 字节偏移、匹配的事件序号、无视觉标记的结束偏移、完整同步帧的起止偏移，以及各目标行的坐标和文本。同步帧必须在对应标记结束之后开始。可用 `events.jsonl` 与 `terminal.ansi` 对照事件和画面。

## Gotchas

夹具的 `plan.json` 选择下一次远程响应。通过时需同时核对 summary 的 `passed`、CLI 退出码及清理结果。速率使用 Unicode 标量权重和最多 21 个观测槽估算，分母取实际到达跨度。faux 响应不参与同会话正文校准；校准门控、大数缩写及同态数值 240 ms 刷新间隔的定向测试见[速率规范](../../../../docs/codex-working-rate.md#verification)。真实 bash 取消的覆盖边界见[文件修改取消边界](../scripts/README.md#file-mutation-cancellation)。运行旅程期间应保留已构建的 dist。
