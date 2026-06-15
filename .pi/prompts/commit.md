---
description: 暂存所有变更并生成符合规范的 commit
argument-hint: "[commit 描述，可选]"
---
请执行以下操作：

1. 执行 `git add -A` 暂存所有变更
2. 查看暂存的变更：`git diff --cached --stat`
3. 根据实际变更内容，生成符合格式的 commit 信息并执行 `git commit -m "信息"`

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
1. `git add -A`
2. 查看 diff --stat 输出
3. `git commit -m "fix(coding-agent): 修复自动补全在嵌套菜单中闪烁的问题"`