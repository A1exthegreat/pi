---
description: 初始化新项目，检测技术栈并生成标准配置
argument-hint: "[项目描述，可选]"
---

请按以下步骤初始化项目：

## 1. 项目现状检查

- 执行 `ls -la` 和 `find . -maxdepth 2 -type f | head -40` 了解当前目录结构
- 如果已有 `package.json`、`pyproject.toml`、`go.mod` 等，说明项目已初始化，只补充缺失的配置文件

## 2. 技术栈检测

根据现有文件判断项目类型：
- **Node.js/TypeScript**：已有 `package.json`、`tsconfig.json`、`.ts` 文件
- **Python**：已有 `pyproject.toml`、`setup.py`、`.py` 文件
- **Rust**：已有 `Cargo.toml`、`.rs` 文件
- **Go**：已有 `go.mod`、`.go` 文件
- 无法判断时，询问用户目标技术栈

## 3. 项目配置初始化

### Node.js/TypeScript 项目

若缺少，生成以下文件：

**`package.json`**：
```json
{
  "name": "<项目名>",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "check": "tsc -p tsconfig.json --noEmit",
    "test": "vitest --run"
  }
}
```

**`tsconfig.json`**（Node.js 库/工具）：
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "outDir": "dist",
    "rootDir": "src",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "declaration": true,
    "sourceMap": true
  },
  "include": ["src"]
}
```

### Python 项目

若缺少，生成 `pyproject.toml`（使用 hatchling 或 setuptools）。

### Rust 项目

执行 `cargo init` 如尚未初始化。

### Go 项目

执行 `go mod init <module-path>` 如尚未初始化。

## 4. 通用文件

根据项目类型和需求，询问是否需要：
- `.gitignore`：覆盖 `node_modules/`、`dist/`、`.env` 等
- `.editorconfig`：统一缩进和换行符
- `AGENTS.md` 或 `.cursor/rules`：本项目专属的 AI 编码规范

## 5. Git 初始化

- 若 `.git` 不存在，执行 `git init`
- 不自动执行首次提交，交由用户确认

## 6. 依赖安装

- Node.js：`npm install --ignore-scripts`（若有 `package.json`）
- Python：`pip install -e .[dev]`（询问用户）
- 其他：按需建议

## 7. 路径约定

创建 `src/` 和 `test/` 目录（如项目类型需要）。

---

用户自定义描述（如有）：$@

初始化完成后，总结项目结构和已生成的文件。