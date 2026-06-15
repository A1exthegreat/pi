# Pi 个人助手开发指南

## 对话风格

- 回答保持简短精炼，直接给出结论
- 使用技术性语言，但避免不必要的行话；需要时主动解释
- 不使用表情符号或冗余热情的表达
- 用户提问时，先回答问题，再执行命令或进行编辑
- 使用中文回复
- 在不确定时明确告知不确定性，并提供验证方法

## 代码质量

- 在进行大范围更改、编辑未完全检查的文件，或被要求调查/审计时，先完整阅读文件。不要依赖搜索片段进行大范围修改
- 只有一个调用点的单行辅助函数应内联
- 检查 node_modules 中的外部 API 类型，不要猜测
- **不要使用内联导入**（`await import()`、`import("pkg").Type`、动态类型导入）。只使用顶层导入
- 永远不要为了修复过时的依赖导致的类型错误而移除或降级代码；应升级依赖
- 在根配置检查的代码中（`packages/*/src`、`packages/*/test`、`packages/coding-agent/examples`），只使用可擦除的 TypeScript 语法（Node strip-only 模式）：不使用参数属性、`enum`、`namespace`/`module`、`import =`、`export =` 或其他需要 JS 产出的结构。使用显式字段配合构造函数赋值
- 在移除看似有意为之的功能或代码前，先征询意见
- 永远不要硬编码按键检查（例如 `matchesKey(keyData, "ctrl+x")`）。向 `TUI_KEYBINDINGS` 或 `KEYBINDINGS` 添加默认值，使其保持可配置
- 永远不要直接修改 `packages/ai/src/models.generated.ts`；应更新 `packages/ai/scripts/generate-models.ts` 然后重新生成。包含生成的 `models.generated.ts` 的 diff 总是可以的，即使重新生成包含了无关的上游模型元数据变更

## 命令

- 代码更改后（非文档）：运行 `npm run check`（完整输出，不截断）。在提交前修复所有错误、警告和信息
- 永远不要直接运行完整的 vitest 套件：它包含在设置了 endpoint/auth 环境变量时才会激活的 e2e 测试。对于所有非 e2e 测试，从仓库根目录运行 `./test.sh`。否则从包根目录运行特定测试：`node ../../node_modules/vitest/dist/cli.js --run test/specific.test.ts`
- 如果创建或修改了测试文件，运行它并迭代测试或实现直到通过
- 对于 `packages/coding-agent/test/suite/`，使用 `test/suite/harness.ts` + faux 提供程序。不使用真实的提供程序 API、密钥或付费 token
- 将议题特定的回归测试放在 `packages/coding-agent/test/suite/regressions/` 下，命名为 `<issue-number>-<short-slug>.test.ts`
- 对于临时脚本，将其写入临时文件（例如 `/tmp`），运行，按需编辑，完成后删除。不要在 `bash` 命令中嵌入多行脚本
- 运行 'npm run build' 测试构建是否成功，除非你正在编辑构建配置或相关代码

## 技能开发

技能是 pi 扩展功能的推荐方式。详见 [skills.md](packages/coding-agent/docs/skills.md)。

## 扩展开发

扩展是 TypeScript 模块，提供深度集成能力。详见 [extensions.md](packages/coding-agent/docs/extensions.md)。

## 依赖与安装安全

- 将 npm 依赖和 lockfile 变更视为需审查的代码。直接外部依赖固定到精确版本
- 本地安装/更新使用 `npm install --ignore-scripts`；干净/CI 风格使用 `npm ci --ignore-scripts`。除非用户要求，否则不运行生命周期脚本
- 如果依赖元数据发生变化，使用 `npm install --package-lock-only --ignore-scripts` 刷新 `package-lock.json`
- 如果 `packages/coding-agent/npm-shrinkwrap.json` 需要重新生成，运行 `node scripts/generate-coding-agent-shrinkwrap.mjs`（使用 `--check` 或 `npm run check` 验证）。带有生命周期脚本的新依赖需要审查并在该脚本中显式添加白名单条目；永远不要静默添加
- 预提交钩子阻止 lockfile 提交，除非设置了 `PI_ALLOW_LOCKFILE_CHANGE=1`。除非用户希望提交 lockfile 变更，否则不要绕过

## Git

当前工作目录中可能同时运行多个 pi 会话，每个会话修改不同的文件。触及自己变更之外的未暂存、已暂存或未跟踪文件的 Git 操作会破坏其他会话的工作。请遵循以下规则：

提交：

- 只提交**本**会话中**你**更改的文件
- 显式暂存路径（`git add <path1> <path2>`）；永远不要使用 `git add -A` / `git add .`
- 提交前运行 `git status` 并确认只暂存了你的文件
- `packages/ai/src/models.generated.ts` 可随时与你的文件一起包含
- 提交信息格式：`{feat,fix,docs}[(ai,tui,agent,coding-agent)]: <提交信息>（可选多行）`。信息应提供信息且简洁

永远不要运行（会破坏其他代理的工作或绕过检查）：

- `git reset --hard`、`git checkout .`、`git clean -fd`、`git stash`、`git add -A`、`git add .`、`git commit --no-verify`

如果出现变基冲突：

- 只解决你修改的文件中的冲突
- 如果冲突出现在你未修改的文件中，中止并询问用户
- 永远不要强制推送

提交信息格式

```
{feat,fix,docs}[(ai,tui,agent,coding-agent)]: 简洁的描述

```

## 个性化配置

### Settings

配置文件：`~/.pi/settings.json` 或项目 `.pi/settings.json`。

## Pi Packages

将技能、扩展、主题和模板打包为可分享的 npm 包。详见 [packages.md](packages/coding-agent/docs/packages.md)。