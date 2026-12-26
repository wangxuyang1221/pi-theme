# Safety Boundaries

## Sub-features

缺失文件、目录、非常规文件、启动器、可执行二进制、带任一 POSIX 执行位的文件及 `.bat`、`.cmd` 在所有入口都应拒绝。无执行位的脚本源码只能交给显式配置的编辑器。文件或配置变化不得让旧选择指向新目标。

## How to get to it (user POV)

先用默认配置让助手提及混合文件，正文与显式本地链接都要检查。再配置 Cursor 并重载，比较原回复和 `/open`。在选择后、确认前更换目标，查看提示并检查没有启动请求。

## Driving it with the PTY

按[驱动说明](../SKILL.md#drive)选 `--case boundaries --case picker --case switching --case invalid`。

- `boundaries` 用目录、FIFO、缺失文件、符号链接到启动器、应用包、伪装的 ELF、Mach-O、FAT、PE、Wasm、LNK、快捷方式头、拒绝后缀及非本地 URI 组成整条无有效目标的回复。默认和显式编辑器下都查完整原始输出和菜单，避免漏掉流式中的短暂链接。
- 在拒绝样本末尾用正文、行内代码和 Markdown 标签分别引用 0755 的 `direct.sh`、无 shebang 的 0755 文本 `exec-text.txt`，以及 0644 的 `test.bat` 和 `test.cmd`。零配置和重载 Cursor 后均须全程无非空 OSC 8。全屏点按每个标签都应零启动。`/open` 显示 `No openable files in the latest reply.`，不出现选择器。
- 另用一条回复只列 0644 的 `script.sh`、`script.py` 和以 `#!` 开头的 `shebang.txt`。显式 `system` 下均无链接，`/open` 只提示 `Configure an explicit editor to open these files.`。重载 Cursor 后原回复的正文和标签均应生效。逐个点按和键盘确认，核对每次只提交一个对应的 Cursor URI，不能执行脚本或交给系统文件关联。
- `picker` 重新指向符号链接，普通屏菜单确认和全屏点按延迟结束时均须拒绝旧目标。`switching` 让配置重载发生在点击确认前。任何旧绑定都不能启动。

## Gotchas

补查文件身份时，在普通屏菜单确认前或全屏单击后的等待期内分别改变目标。只更新访问时间、保持修改时间不变时应正常打开一次。原地等长改写并改变修改时间，或用 `chmod` 新增单个执行位时，均应给出相应诊断且零启动。

用 `chmod` 明确设置夹具权限。仅从后缀或 shebang 无法判断是否带执行位。POSIX 的结果不能推断 Windows 上 `PATHEXT`、盘符、UNC、设备名与备用数据流处理。参照[目标测试](../../../../extensions/file-opener/__tests__/targets.test.ts)和[启动测试](../../../../extensions/file-opener/__tests__/launch.test.ts)补查，原生平台未跑时保留未验证项。
