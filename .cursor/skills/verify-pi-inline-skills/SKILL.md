---
name: verify-pi-inline-skills
description: "Verify the inline-skills Pi plugin ($skill autocomplete, multi-skill injection, transcript card, /inline-skills config, duplicate install) on stock Pi 1.11.0 alone and with codex-ui / claude-code-ui / antigravity-ui in both load orders, through a real PTY in regular and fullscreen TUI. Use after changing extensions/inline-skills, shared/ui/skill-mentions.ts or theme-specific skill rendering and editor bridges."
---

# Verify Pi Inline Skills

## Launch

在仓库根目录安装依赖并构建全部插件。inline-skills 与三个主题插件都在构建时打入 `shared/ui` 代码，因此改动共享桥接后必须重新构建。终端驱动使用 Conda 环境 `codex-py312` 中的 `pyte==0.8.2`，PATH 需提供 `git` 与 `pnpm`。运行 `stock` 或两个 Antigravity case 时，Pi 文件补全还需要 PATH 中的 `fd`（或 `fdfind`）。模型边界由 [model-provider.ts](../../../test-support/terminal/model-provider.ts) 中的 `fauxProvider` 替代，无需 API key。

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
```

Pi 是短生命周期 TUI，没有常驻服务。每个 case 在 `.tmp/verify-pi-inline-skills/<case>-<mode>-<ns>/scratch-*/` 下创建独立的 `HOME`、`PI_CODING_AGENT_DIR`、`XDG_*`、会话目录与 Git 工作区，并在其中启动自己的 Pi 进程，多个 case 互不干扰。启动以 faux provider 在 `session_start` 写出 `themes` 事件为就绪信号。

## Doctor

```bash
conda run -n codex-py312 python -c "import sys; sys.path.insert(0, '.cursor/skills/verify-pi-inline-skills/scripts'); import json, inline_journey as j; print(json.dumps(j.doctor_payload(j.PACKAGES), indent=2))"
```

只读检查会核对 Pi 宿主四个包的版本是否均为锁定的 `1.11.0`、四个插件的构建文件是否齐全，以及 manifest 中扩展与主题入口是否符合预期（inline-skills 没有主题）。驱动在安装和每次启动前把所选插件的检查结果写入证据目录的 `doctor-*.json`，安装时按 `filesSha256` 逐项比对解包后的入口、运行时、分块、包元数据及主题。任何异常先看 Doctor，再从干净配置重跑。

## Drive

```bash
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-inline-skills/scripts/verify.py
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-inline-skills/scripts/verify.py --mode regular --case stock
conda run --no-capture-output -n codex-py312 python .cursor/skills/verify-pi-inline-skills/scripts/verify.py --mode both --case antigravity-theme-first --case antigravity-inline-first
```

默认在 `regular` 与 `fullscreen` 两种模式下运行全部 case；`--mode` 选择单一模式，`--case` 可重复以挑选 case：

| Case | Installed packages (load order) | Covers |
| --- | --- | --- |
| `stock` | inline-skills | 补全、CJK、误触发防护、注入、卡片、配置命令、窄终端、恢复与分叉、Shift 删除键改绑、`@-` 文件补全、同名文件与技能、词中快速 Tab 和 `/tree` 回填后单次技能注入 |
| `nocolor` | inline-skills，环境 `NO_COLOR=1` | 着色不添加 SGR |
| `duplicate` | inline-skills + `-e` 第二份副本 | 单一所有者与一次警告 |
| `codex-theme-first` / `codex-inline-first` | codex-ui 与 inline-skills 两种顺序 | Codex 桥接 |
| `claude-theme-first` / `claude-inline-first` | claude-code-ui 与 inline-skills 两种顺序 | Claude 桥接 |
| `antigravity-theme-first` / `antigravity-inline-first` | antigravity-ui 与 inline-skills 两种顺序 | [Prism Thread 菜单与激活卡片、草稿、技能栏和满宽 Razor Strip](features/theme-bridge.md#antigravity) |

每个 case 都把插件 `pnpm pack` 成 tarball、解包后用原生 `pi install` 注册，并核对 `settings.json` 的 `packages` 顺序。测试 Skill 默认写入隔离的 `<agent>/skills/<name>/SKILL.md`（`log-analyzer`、`report-gen`、`release-check`（`disable-model-invocation: true`）、`temp-guide`）。`stock` 另用 [file_collision.py](scripts/file_collision.py) 创建用户技能 `tiny-audit` 与根目录文件 `$tiny-audit`。两个 Antigravity case 在隔离的配置中信任临时工作区，将 `temp-guide` 放在 `workspace/.pi/skills/` 下以验证 `project` 标签。

交互通过真实按键、鼠标报告和 CLI 参数完成。每个 Antigravity case 依次启动真彩色、256 色与 `NO_COLOR=1` 三个 Pi 进程。全屏模式额外发送鼠标滚轮、按下和释放事件。断言与用户承诺的对应关系见 [Feature map](features/README.md)。

## Evidence

每个 case 的证据目录 `.tmp/verify-pi-inline-skills/inline-<case>-<mode>-<ns>/` 包含：

- `journey.json`：按 feature ID 标注的全部断言、每次按键（字节与时间）、命名帧（文本、尺寸、逐单元格样式）、安装命令与进程清理状态。
- `terminal-<n>.ansi`：每次 Pi 启动的原始 PTY 字节流，可用于复查 SGR 序列。
- Antigravity 帧的 `underlines` 按 `[行, 列, RGB]` 记录带下划线的单元格，坐标从 0 开始，普通下划线的颜色为 `null`。按 `process` 选择对应的 ANSI 文件，按 `rawOffset` 定位帧末尾。
- `events.json`：faux provider 记录的 `request`（模型实际收到的完整上下文）、`commands`、`themes`、`agent_settled` 等事件，由 [live_event_records.py](../../../test-support/terminal/live_event_records.py) 读取。
- `agent/`、`sessions/`、`workspace/`：清理前复制出的 Pi 配置、会话 JSONL（含 `inline-skills/activation` 条目）与工作区。
- `pack-*`、`install-*`、`doctor-*.json`、失败时的 `failure.txt`。

每轮运行结束还会写 `.tmp/verify-pi-inline-skills/summary-<ns>.json`，汇总各 case/模式的通过数与失败断言。证明标准：只走真实用户路径，不调用插件内部 setter；同时核对屏幕、模型请求与会话文件三方面的副作用。失败断言不得通过放宽断言来“修复”；先判断是产品缺陷还是驱动问题，产品缺陷连同证据交给实现方。

## Verification self-check

选取旅程和汇报前，先核对功能图是否包含本次所有入口、结果与副作用，再检查实际证据能否区分正确行为和可能的错误。例如菜单渐变应看逐列下划线，注入顺序应看模型请求和会话。缺证据的目标单独列出，补齐后重跑。

## Cleanup

驱动只终止自己 fork 的 Pi 进程组（先 `/quit`，异常时 `SIGTERM` 再 `SIGKILL`），从不按进程名杀进程。所有进程确认退出（`journey.json` 中每个进程的 `stopped`、`groupStopped` 为 `true`）后删除 `scratch-*` 目录，`scratchRemoved` 记录结果；证据目录保留。需要手动清理旧证据时：

```bash
rm -rf .tmp/verify-pi-inline-skills
```

## Helpers

- [verify.py](scripts/verify.py)：入口，`--mode regular|fullscreen|both`、`--case <name>`（可重复，或 `all`）。退出码 0 表示所选 case 全部通过。
- [antigravity.py](scripts/antigravity.py)：Antigravity 组合的键鼠交互、宽度边界、逐列颜色、字节量表和降级显示。
- [inline_journey.py](scripts/inline_journey.py)：在 [pty_journey.py](../../../test-support/terminal/pty_journey.py) 的 `PtyJourney` 之上增加证据目录迁移、多包按序安装、Skill 夹具、CJK 宽字符列映射（`line_text_cols`）、颜色采样（`fg_of`、`bg_of`、`cell_after`）、模型请求与会话读取，以及期望注入文本构造（`expected_injection`）。
