# References

## Sub-features

助手正文中的相对路径、绝对路径、裸文件名、家目录、项目外文件、行内代码和 Markdown 标签都要找到正确文件。只按当前会话目录解析相对路径。正文外的同名文件不得混入。

## How to get to it (user POV)

让助手在一条回复里列出代码和文档，包含中文标点、含空格的文件名、路由目录、表格和链接。查看每处可点击文字，再输入 `/open` 对照标签实际指向的文件。展开 Read 工具，观察其输入和输出。

## Driving it with the PTY

按[驱动说明](../SKILL.md#drive)选 `--case references --case picker --case home --case cwd --case stock`。

- `references` 用 Cursor，`picker` 用零配置。在工作区同时创建 `docs/notes.md draft.md`、`docs/notes.md` 和 `draft.md`，第一条回复只引用行内代码 `` `docs/notes.md draft.md` ``。整段含空格必须共用一个链接，邻格不带链接。普通屏从流式开始只能发出完整文件名的 URI，空格编码为 `%20`。全屏分别点按首字、空格和末字，每次只打开完整路径一次。再核对[选择器](picker.md)和三个文件的内容。
- 用 `` `src/a.ts, src/b.ts` `` 对照，显式逗号分隔的两个文件各有自己的链接和菜单项。全屏逐个点击须分别命中。
- `references` 在 320 列验证绝对路径、`../`、`./`、项目内外和编码空格。嵌套目录里另有同名 README 和只存在于子目录的文件，菜单不得递归补全。回到 140 列，逐格核验 `请看src/main.ts:42这个文件`、`docs/架构设计.md`、`app/(auth)/[id]/page.tsx`、列表和表格。README 标签应指向 `other.md`。再缩到 48 列核对表格。
- `home` 在隔离 HOME 创建三个不同目标，正文、行内代码、本地标签各引用一个。菜单三项均保留 `~/`，普通屏 URI 和全屏启动请求须指向该 HOME。
- `cwd` 用 `/usr/bin/env -C` 从另一个目录启动 Pi，传入原会话文件。当前进程目录下放同名 README 和仅在那里存在的另一文件，恢复前后均只解析会话目录内的 README。
- `stock` 用独立文件检查用户和思考区。Read 旅程按 Ctrl+O 展开输出，围栏、缩进代码和输出的专用文件均没有助手链接或菜单项。

## Gotchas

原版 Pi 的 Read 参数自身含 `file://`，切换到 Cursor 或全屏后仍保留原生目标。补查网址形文件名、含控制字符的正文、图片、HTML、数学片段和折行两端的命中。用[解析测试](../../../../extensions/file-opener/__tests__/references.test.ts)交叉核对平台分支。
