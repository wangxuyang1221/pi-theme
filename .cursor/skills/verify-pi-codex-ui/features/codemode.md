# Codemode tree and inspector

## Sub-features

- `ui-codemode-order`：调用树按开始顺序保持父子。
- `ui-codemode-failure`：父完成仍显示子失败。
- `ui-inspect-tabs`：inspect 切换 Calls/Script/Output。
- `ui-inspect-scroll`：选择与滚动显示对应详情。
- `ui-codemode-cache`：缓存淘汰明确标识缺失。
- `ui-codemode-resume`：恢复只重建已保存元数据。

## How to get to it (user POV)

codemode 工具；默认 Ctrl+O 展开；/inspect；Tab/Shift+Tab；方向键/翻页。展开键遵循 `app.tools.expand`，fixture 的 `--custom-keys` 使用 F3。

使用 `--custom-keys` 时，F2 前进、Shift+Tab 后退、F5/F6 选择调用、F7/F8 翻页、F4 关闭。按 F3 展开后，驱动写入新配置并重载，核对同一历史行显示 F9；当向下选择改绑到 Shift+Tab 时，该键应在 Calls 中选中下一行。嵌套子渲染器及详情缓存的同对象失效由下方 integration 定向测试覆盖。

## Drive

MCP 资源、嵌套搜索工具、三套主题样式及导出另跑 [MCP and Codemode 旅程](remote-tools.md)。本页覆盖原生文件工具的副作用、历史重建、改键及压缩。

1. 按[主入口](../SKILL.md#drive)运行 `codex-ui` 与 `codex-ui-fullscreen`。真实 QuickJS 与本地 MCP 执行后，检查 Script completed 和 1 failed、Output to model 与子结果分离。默认 many 的 24 个调用全部成功。预览外失败使用 codemode fixture 的 hiddenfail；缓存、真实方向键/PgDn/PgUp/Shift+Tab、原生 `/resume` 与 `/tree` 使用 [正式 CLI 旅程](../scripts/README.md#run) 的 `cli.py regular/fullscreen`，核对超过 4MiB 后旧项 Raw result unavailable、末项仍可查看，并在恢复/导航后发送模型请求验证保存上下文。fixture 的公开 navigateTree API 证据和原生选择器证据分别记录。
2. 默认展开键为 Ctrl+O。验证 F3 展开时运行 `"${PI_PYTHON:-python3}" extensions/codex-ui/__tests__/codemode-pty.py --custom-keys`（fullscreen 加 `--fullscreen`）。
3. 单独运行 [codemode JSON 旅程](../RECIPES.md#entry-points)，检查 F3 展开、四个原生子工具的结果、两个工作文件和 inspector 的三页快照。

```bash
pnpm test extensions/codex-ui/__tests__/codemode-integration.test.ts extensions/codex-ui/__tests__/codemode-model.test.ts
```

## Gotchas

缓存缺失不能当作工具失败或回滚，父脚本完成不能当全部子调用成功。

4 MiB 指缓存的记账预算，按捕获字符与元数据开销计算，不等于读取文件的累计字节。nested 场景自动检查工具出现，父子位置和兄弟开始顺序还需审查保存画面及定向模型测试，不能只凭该场景退出成功判定。
