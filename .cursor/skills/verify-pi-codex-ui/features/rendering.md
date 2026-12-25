# Shared rendering

三套主题在 Pi 的普通终端和全屏终端使用同一批验收输入。工具执行、输出折叠、换肤、输入和会话切换均应保留各主题的既有表现。

## Sub-features

- 流式 Bash 的可见内容跟随最新事件。输出越过宿主截断预算时，已移出截断窗口的内容消失，保留的尾行仍可展开，保存路径能读到完整原始字节。
- 用完整输入新建的组件作为同一宽度、折叠状态和主题下的参照。Bash、Read、MCP、Diff 和回复 Markdown 的文本、折行和 ANSI 样式在追加、替换、缩放、展开及失效后应一致。用于换肤的变体保留主题名和其余配色，只修改一项实际可见的主题色。
- PTY 中先验证独立安装的首绘，工具运行中粘贴并编辑包含中文的草稿，缩放后核对终端仍呈现最新草稿和输出。工具结束后依次运行 `/new` 和 `/resume`，核对原工具卡的文本、折行、单元格样式及完整输出文件。
- MCP 的输入和响应使用合成凭据检验脱敏。动态状态、嵌套结果、导出及分支资源的生命周期分别由 [Working](working.md) 和 [MCP and Codemode](remote-tools.md) 旅程验证。

## How to get to it (user POV)

在需要验收的 Pi 会话中提交会调用工具的请求。执行期间编辑草稿并缩放终端，用 Ctrl+O 切换工具详情。任务结束后进入 `/new`，再从 `/resume` 选择原会话。主题配色通过 Pi 设置切换。

## Driving it with Pi components and PTY

先按对应主题的 Launch 构建。当前 checkout 中串行运行以下命令，每个终端用例开始前都会记录该主题的包与宿主预检。

```bash
pnpm exec node .cursor/skills/verify-pi-codex-ui/scripts/render-equivalence.mjs all
for profile in codex-ui claude-code-ui antigravity-ui; do
  for mode in regular fullscreen; do
    conda run --no-capture-output -n codex-py312 python \
      .cursor/skills/verify-pi-codex-ui/scripts/render-pty.py "$profile" "$mode" || exit 1
  done
done
```

组件入口也可只接收一个主题的插件名。组件驱动通过 Pi 的资源加载和工具渲染器解析加载已构建的扩展，向原版 `ToolExecutionComponent` 与 `AssistantMessageComponent` 提交受控更新。参照组件使用单独加载的扩展实例，并且只接收当前完整状态，避免参照组件复用已挂载组件的缓存。PTY 以预设离线模型提交指令，用两个文件信号分段放行真实 Bash 输出。通过工具更新事件和完成同步的终端画面确认每一段已呈现后，再发送下一步按键。

组件驱动将完整 `dist/` 复制到隔离目录，参考实例从 `reference-theme.mjs` 加载自己的运行时和延迟模块。组件比对保存到 `.tmp/test-results/render-equivalence-*/<profile>.json`。用 `filesSha256` 核对入口、运行时、分块与主题。核对失败检查的阶段、宽度和首个不同的 ANSI 行。使用两份证据里的 `frames` 比较不同版本的同一检查点。PTY 证据位于 `.tmp/test-results/<profile>-render-<mode>-*/`，包括 `journey.json` 的按键和画面、`events.json` 的更新与结果以及 `terminal-*.ansi`。失败后核对证据，确保本次进程和进程组已停止、scratch 已清理，再从干净会话复跑。保存输出的字节校验在清理前完成。

## Gotchas

Claude 的折叠预览保留部分开头和尾部。三个主题用同一个中间行判断是否展开。在普通屏中，Pi 的 Ctrl+O 通知可能留在工具与回复之间，卡片比对仅排除这条宿主通知及消息间空行。

组件验收证明已挂载和新建组件处理同一状态的等价性，PTY 证明输入路径、真实 Bash 截断和磁盘恢复兼容性。验证用户可见行为变更时，继续执行对应主题的完整终端旅程。性能比较使用相同机器和宿主版本，在各自构建的基线与候选上运行相同工作负载，报告分布和实际差异。验收脚本的等待上限用于识别挂起，不能作为性能结论。
