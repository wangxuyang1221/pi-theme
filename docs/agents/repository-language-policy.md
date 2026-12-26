# Repository Language Policy

## Default Policy

本 policy 适用于本仓库中由 agent 创建、修改或发布的 text artifacts；未覆盖的分区默认使用英文。

| Artifact / Partition | Language |
| --- | --- |
| metadata / frontmatter, document titles, section headings | English |
| document body text, `AGENTS.md` rule text, skill body prose | Chinese |
| source code comments, public API doc comments, identifiers | English |
| log messages, structured log keys, test names, assertion messages | English |
| user-facing product copy | English by default |
| issue / PR title and description | Chinese |
| commit message subject / body / footer | Chinese (Conventional Commit `type` and `scope` stay English) |
| terms / glossary entries | English term + Chinese explanation |
| commands, paths, config keys, labels, branch names, commit hashes, code blocks | Keep original |
| quoted source text / examples | Keep original (explain in Chinese when needed); examples follow surrounding context |
