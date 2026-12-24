# Safety Boundaries

## Sub-features

缺失、目录、非常规文件、启动器和可执行二进制在所有入口都应拒绝。脚本文本单独检查。文件或配置变化不得让旧选择指向新目标。

## How to get to it (user POV)

先用默认配置让助手提及混合文件，正文与显式本地链接都要检查。再配置 Cursor 并重载，比较原回复和 `/open`。在选择后、确认前更换目标，查看提示并检查没有启动请求。

## Driving it with the PTY

按[驱动说明](../SKILL.md#drive)选 `--case boundaries --case picker --case switching --case invalid`。

- `boundaries` 用目录、FIFO、缺失文件、符号链接到启动器、应用包、伪装的 ELF、Mach-O、FAT、PE、Wasm、LNK、快捷方式头、拒绝后缀及非本地 URI 组成整条无有效目标的回复。默认和显式编辑器下都查完整原始输出和菜单，避免漏掉流式中的短暂链接。
- 将 `.sh`、`.py`、只有 shebang 的文本和只有 POSIX 执行位的文本分开。系统关联下无链接，选择器提示需要编辑器；明确指定 Cursor 后，正文和标签链接生效，选择器或全屏点击仅提交给编辑器。不得执行脚本内容。分别报告此行为与禁止可执行文件的要求是否一致。
- `picker` 重新指向符号链接，普通屏菜单确认和全屏点按延迟结束时均须拒绝旧目标。`switching` 让配置重载发生在点击确认前。任何旧绑定都不能启动。

## Gotchas

脚本的显式编辑器准入是需要单独说明的边界。POSIX 的结果不能推断 Windows 上 `PATHEXT`、盘符、UNC、设备名与备用数据流处理。参照[目标测试](../../../../extensions/file-opener/__tests__/targets.test.ts)和[启动测试](../../../../extensions/file-opener/__tests__/launch.test.ts)补查，原生平台未跑时保留未验证项。
