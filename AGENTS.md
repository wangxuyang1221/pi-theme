# AGENTS.md

- `extensions/codex-ui/`、`extensions/claude-code-ui/`、`extensions/antigravity-ui/`、`extensions/inline-skills/`、`extensions/fast-mode/` 与 `extensions/file-opener/` 是可独立安装的 Pi 插件。UI 主题插件各自在 `src/`、`themes/` 和 `__tests__/` 维护自己的界面、主题与测试；`extensions/inline-skills/` 为无主题功能插件，提供行内 `$skill` 多技能激活，并通过被动桥接与主题编辑器协作；`extensions/fast-mode/` 为无主题功能插件，提供 ChatGPT 订阅路由的 Fast/Ultrafast `service_tier` 切换、首 token 前静默降级及原版与主题底栏桥接；`extensions/file-opener/` 为无主题功能插件，提供助手回复本地文件引用识别、按配置/系统默认编辑器打开与行列定位及 `/open` 键盘选择器。`dist/` 是构建产物。
- 多个插件复用的宿主生命周期、数据模型、工具执行、行内技能着色与速度档位底栏桥接放在 `shared/ui/`。每个发布包在构建时打入所需的共享代码。
- 改动某个插件的用户行为，运行对应的 [Codex UI 验收](.cursor/skills/verify-pi-codex-ui/SKILL.md)、[Claude Code UI 验收](.cursor/skills/verify-pi-claude-code-ui/SKILL.md)、[Antigravity UI 验收](.cursor/skills/verify-pi-antigravity-ui/SKILL.md)、[Inline Skills 验收](.cursor/skills/verify-pi-inline-skills/SKILL.md)、[Fast Mode 验收](.cursor/skills/verify-pi-fast-mode/SKILL.md) 或 [File Opener 验收](.cursor/skills/verify-pi-file-opener/SKILL.md)。改动共享行为时覆盖受影响的插件。
- Node.js 和 pnpm 版本分别以 `package.json` 的 `engines.node`、`packageManager` 为准。使用 `pnpm install --frozen-lockfile --ignore-scripts` 安装依赖，使用锁定的原版 Pi 宿主。
- 仓库基础设施统一使用 pnpm。添加或修改脚本、文档和 CI 时使用 `pnpm` 或 `pnpm exec`；Vitest 测试通过 `pnpm test` 运行，以使用仓库的配置与凭据隔离入口。
- 首次检出并安装依赖后，运行 `pnpm run hooks:install` 和 `pnpm run hooks:check`。提交门禁及误报处理见 [测试说明](docs/testing.md#commit-gates)。
- 完成前运行 `pnpm run check`，覆盖范围以 `package.json` 的 `scripts.check` 为准。涉及终端交互或其他用户行为时，再按 [测试说明](docs/testing.md) 和对应验证 skill 执行受影响的验收；基础检查通过不代表完整用户流程或联网行为已验证。

## Agent skills

### Enforced rules

| 规则 / 防范的错误类别 | 强制执行机制 |
| --- | --- |
| Markdown 前缀安全与 `grep`/`find`/`ls` 输出解析统一归口，不得在单插件重写或用文件名正则猜上下文 | [markdown-prefix.ts](shared/ui/markdown-prefix.ts) + [explore-output.ts](shared/ui/explore-output.ts) + [shared-output-and-markdown.test.ts](test-support/__tests__/shared-output-and-markdown.test.ts) |
| Diff 折叠不得混用源码剩余行与视觉折行计数；编辑器左侧槽渲染与鼠标命中必须共用坐标偏移 | [native-tools.ts](shared/ui/native-tools.ts)（删除裸 `remaining` + 单位品牌类型）+ [profile-editor.ts](shared/ui/profile-editor.ts) + [diff-and-editor-contracts.test.ts](test-support/__tests__/diff-and-editor-contracts.test.ts) |
| 测试进程不继承父 shell 的 `NO_COLOR`/`FORCE_COLOR` 颜色开关（用例内局部改 env 走 `withEnv`） | [environment.mjs](test-support/environment.mjs) + [env.ts](test-support/env.ts) + [env-isolation.test.ts](test-support/__tests__/env-isolation.test.ts) |
| 多插件发布清单与 `shared/ui`、skill 脚本类型检查不得遗漏单插件 | [plugins.json](config/plugins.json) + [check-package.mjs](scripts/check-package.mjs) + [typecheck.mjs](scripts/typecheck.mjs) + [shared/ui/tsconfig.json](shared/ui/tsconfig.json) + [tsconfig.tests.json](tsconfig.tests.json) |
| 实时 `events.jsonl` 必须经由 `live_event_records.read_records` 读取 | [live_event_records.py](test-support/terminal/live_event_records.py) + [test_event_records.py](.cursor/skills/verify-pi-codex-ui/scripts/test_event_records.py) |
| 修改工具渲染缓存时，须保证主题依赖完整（只替换一种相关配色比较已挂载视图与新建视图） | [syntax-palette.ts](shared/ui/syntax-palette.ts) + [codemode-diff-theme.test.ts](extensions/codex-ui/__tests__/codemode-diff-theme.test.ts) |
| 修改终端任务状态时，须将生命周期事件与完整绘制帧配对并覆盖各主题插件普通和全屏模式 | [working-pty.py](scripts/working-pty.py) + [working_journey.py](test-support/fixtures/working/working_journey.py) |
| 行内 `$skill` 语法解析与零宽光标安全着色不得在主题插件复制实现，须保持单源语法、不向光标 APC 标记内写入 SGR 且不改写用户消息原文 | [grammar.ts](extensions/inline-skills/src/grammar.ts) + [skill-mentions.ts](shared/ui/skill-mentions.ts) + [grammar-and-provider.test.ts](extensions/inline-skills/__tests__/grammar-and-provider.test.ts) + [runtime-and-painter.test.ts](extensions/inline-skills/__tests__/runtime-and-painter.test.ts) |
| 速度档位（Fast / Ultrafast）仅作用于官方 ChatGPT 订阅 OAuth 路由，不得缓存能力目录到磁盘（进程内快照仅跨 `/new`、`/resume`、`/fork` 复用，`/reload` 与退出时清空）、不得覆盖上游 `service_tier`、不得在 `NO_COLOR=1` 下输出 ANSI 且双闪电不得截断成单闪电 | [service-tier.ts](shared/ui/service-tier.ts) + [catalog.ts](extensions/fast-mode/src/catalog.ts) + [request.ts](extensions/fast-mode/src/request.ts) + [catalog-and-routes.test.ts](extensions/fast-mode/__tests__/catalog-and-routes.test.ts) + [command-and-lifecycle.test.ts](extensions/fast-mode/__tests__/command-and-lifecycle.test.ts) + [service-tier-ui.test.ts](test-support/__tests__/service-tier-ui.test.ts) |
| 交互式测试与验收必须从单一种子预置宿主首启设置，不得在插件运行时篡改或屏蔽宿主首启行为 | [host-first-run-settings.json](test-support/fixtures/host-first-run-settings.json) + [check-pi-host.mjs](scripts/check-pi-host.mjs) + [host_first_run.py](test-support/terminal/host_first_run.py) + [pty_journey.py](test-support/terminal/pty_journey.py) |
| 本地文件打开插件不得在自动识别路径上新增下划线/SGR 样式、不得通过未核验或流式中的本地链接泄露目录/可执行文件、不得修改消息原文，并在全屏双击选词与启动前均完成安全复验 | [decoration.ts](extensions/file-opener/src/decoration.ts) + [targets.ts](extensions/file-opener/src/targets.ts) + [fullscreen.ts](extensions/file-opener/src/fullscreen.ts) + [markdown-contract.test.ts](extensions/file-opener/__tests__/markdown-contract.test.ts) + [fullscreen-contract.test.ts](extensions/file-opener/__tests__/fullscreen-contract.test.ts) |

### Repository language policy

Agent 创建、修改或发布 text artifacts 前，必须先读取 `docs/agents/repository-language-policy.md`。

### Commit message policy

Agent 创建 commit message 前，必须先读取 `docs/agents/commit-message-policy.md`；该 policy 只约束 agent 创建的提交信息，不约束何时提交或如何执行 git commit。
