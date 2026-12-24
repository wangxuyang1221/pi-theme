# Editors and Config

## Sub-features

无配置时走系统关联。显式文件关联按最长后缀匹配，未命中的文件用通用编辑器。能定位时保留位置精度。配置错误和启动失败要能诊断。

## How to get to it (user POV)

输入 `/open config` 获取实际配置路径，查看默认模式和编辑器。在该位置保存版本 1 配置，运行 `/open reload` 和 `/open status`，点击原回复或用选择器重新打开。示例如下。

```json
{
  "version": 1,
  "defaultEditor": "vscode",
  "associations": { ".ts": "cursor", ".tsx": "cursor", ".d.ts": "zed", ".md": "system", ".rs": "sublime" }
}
```

## Driving it with the PTY

按[驱动说明](../SKILL.md#drive)选 `--case editors --case cli-only --case invalid --case stream`。

- `editors` 在无配置下逐一打开源码、README、PNG、PDF 和带 RTF 头的 `notes.rtf`。普通屏核对系统文件 URI，全屏逐项点按，两种模式均用 `/open` 逐项确认。每次启动只传一个对应的文件 URI，配置文件不应被创建。加载 VS Code 后验证原回复重绘，再加载示例配置并写入损坏的 JSON。重载失败后仍按最近有效配置匹配。逐项比对启动记录中的路径、编辑器、参数个数和次数。
- 双通道模板偏好 URI。行定位能力相同时使用 URI，范围仅命令支持时传 `--range`、`42-56`、`--` 和一个完整文件参数。普通屏的同一范围可降到第 42 行。路径中的空格、美元号与分号不得拆成额外参数。模拟找不到编辑器和退出码 17，核对诊断和零回退。
- `cli-only` 让普通文件和 Sublime 文件同屏出现。普通屏后者无 URI，宿主仍可交互，选择后向 `subl` 传一个带行号的参数。全屏直接点按也只启动一次。
- `invalid` 从损坏配置启动，要求警告且无本地链接。修复并重载后原标签及菜单可用。位置形式另见[点击旅程](click-and-copy.md)。

## Gotchas

检查每个[编辑器预设](../../../../extensions/file-opener/src/presets.ts)变更时，按其定位能力补测文件、行、列和范围，命令模板与支持的降级见[配置测试](../../../../extensions/file-opener/__tests__/config-and-plans.test.ts)。启动请求只能证明交给了哪个程序及参数。实际打开的应用、窗口、光标与选区仍需对应环境实测。
