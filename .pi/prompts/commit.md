---
description: 暂存所有变更并生成符合规范的 commit
argument-hint: "[commit 描述，可选]"
---
请执行以下操作：

1. 执行 `git status --short` 查看当前所有变更
2. 根据变更文件的相关性，有选择地用 `git add <file>...` 暂存属于同一逻辑变更的文件
3. 查看暂存的变更：`git diff --cached --stat`
4. 根据暂存的变更内容，生成符合格式的 commit 信息并执行 `git commit -m "信息"`

commit 信息格式：
{feat,fix,docs}[(ai,tui,agent,coding-agent)]: 简洁的描述

规则：
- 类型：feat（新功能）、fix（修复）、docs（文档）
- 范围（可选）：ai、tui、agent、coding-agent
- 描述：中文，简洁，首字母不大写，末尾不加句号
- 如果有多个不同类型的变更，使用多行提交（每行一个）

自定义描述（如有）：$@

---
示例输出步骤：
1. `git status --short` 查看变更
2. `git add packages/coding-agent/src/autocomplete.ts` 暂存相关文件
3. `git diff --cached --stat` 查看暂存内容
4. `git commit -m "fix(coding-agent): 修复自动补全在嵌套菜单中闪烁的问题"`