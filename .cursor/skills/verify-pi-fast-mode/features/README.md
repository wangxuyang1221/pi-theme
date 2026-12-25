# Fast Mode Feature Map

| Feature | Cases |
| --- | --- |
| [Speed selection](selection.md) | `offline`, `stock`, `partial-settings`, `cli-overrides`, `invalid-settings`, `standard-only`, `unsupported-provider`, `non-oauth`, `foreign-provider`, `duplicate`, `sticky` |
| [Speed badge](footer.md) | `nocolor`, `codex-theme-first`, `codex-fast-first`, `claude-theme-first`, `claude-fast-first` |
| [Same-turn recovery](recovery.md) | `fallback` |
| [Catalog availability](catalog.md) | `catalog-lifecycle`, `catalog-slow-picker`, `catalog-slow-turn`, `catalog-retry-success`, `catalog-retry-failure`, `catalog-auto-recovery` |
| [Default route startup](catalog.md#default-route-startup) | `catalog-startup`, `catalog-startup-combined`, `catalog-startup-override`, `catalog-startup-offline`, `catalog-startup-observed`, `catalog-startup-foreign` |
| [Combined extensions](#combined-extensions) | `combined-stock`, `combined-codex`, `combined-codex-reverse`, `combined-claude`, `combined-claude-reverse`, `combined-antigravity`, `combined-antigravity-reverse` |

## Combined extensions

`combined-stock` 安装 Inline Skills 与 Fast Mode。三个主题各按「主题 → Inline Skills → Fast Mode」和相反顺序（`-reverse`）运行。用 [CLI 驱动](../SKILL.md#drive) 的 `--case` 选择场景，在普通和全屏下核对安装顺序与输出。

执行 `/fast ultra`，用 `@tiny-au` 和 Tab 选中[同名文件](../../verify-pi-inline-skills/scripts/file_collision.py)，确认没有提交，再按 Enter。接着发送 `$tiny-audit and $tiny-audit`。检查 140 和 48 列底栏各有一处双闪电、两次请求均为 `ultrafast`、两条消息原文均保留，且只有第二条消息保存一次激活。受控传输解压后只记录正文标记出现次数 `skillBodies`，应依次为 0 和 1。此项验证离线请求内容，不证明真实订阅资格。
