# File Opener Feature Map

按用户入口选择[驱动场景](../SKILL.md#drive)，两种终端模式都要运行。表中为自动场景；每页的 Gotchas 另列补证要求。

| Feature | Entry points | Cases |
| --- | --- | --- |
| [References](references.md) | 助手正文、行内代码中的空格与逗号、Markdown、本地路径与工具边界 | `references`、`picker`、`home`、`cwd`、`stock` |
| [Editors and config](editors.md) | 零配置打开源码、Markdown、PNG、PDF 与 RTF，关联、位置、诊断、重载 | `editors`、`cli-only`、`invalid`、`stream` |
| [Click and copy](click-and-copy.md) | 点击、拖选、双击、复制、外链、禁用与外观 | `stock`、`urls`、`disabled`、`nocolor`、`stream`、`wrap` |
| [Picker](picker.md) | 最新回复、含空格的唯一目标、选择、取消、替换和删除 | `picker`、`references`、`history`、`stock`、`stream`、`editors` |
| [Safety boundaries](boundaries.md) | 拒绝可执行文件与目录、脚本源码仅交显式编辑器、目标变更 | `boundaries`、`picker`、`switching`、`invalid` |
| [Composition and lifecycle](composition.md) | 独立安装、三主题双顺序、重复安装、会话与模式切换 | `stock`、`duplicate`、`lifecycle`、`switching`、`history` 和六个[主题组合](composition.md#driving-it-with-the-pty) |

涉及组合时同步参照 [Codex UI](../../verify-pi-codex-ui/features/layout.md)、[Claude Code UI](../../verify-pi-claude-code-ui/features/terminal.md) 和 [Antigravity UI](../../verify-pi-antigravity-ui/features/terminal.md)。与其他无主题插件共同加载的独立检查见 [Inline Skills](../../verify-pi-inline-skills/features/theme-bridge.md) 和 [Fast Mode](../../verify-pi-fast-mode/features/README.md)。
