# Agent 上下文加载

[English](agent-context-loading.md)

[AGENTS.md](../AGENTS.md)维护协作约定和任务入口。客户端未自动发现时，从[项目说明](../README.zh-CN.md#开发与验证)打开。Claude Code 对 [AGENTS 的支持](https://code.claude.com/docs/en/memory#agents-md)取决于版本、模式和上级目录指令，需在实际会话中核对。个人技能与插件可选。

## 按需加载

[Claude 钩子](../.claude/hooks/context.mjs)由[项目设置](../.claude/settings.json)注册。客户端须信任并允许钩子执行，使用 Node 与 `CLAUDE_PROJECT_DIR`。它处理 `Read`、`Edit`、`Write`，解析新旧路径及上级符号链接，忽略仓库外目标。

| 文件 | 加载内容 |
| --- | --- |
| 源码、包、构建文件和匹配的根配置 | [工作指南](agent-guide.zh-CN.md) |
| 各工作区包的 `packages/<owner>/src/` | [任务索引](../AGENTS.md#task-context)所列对应包的英文 README |
| `scripts/eval/` | [评测包](../packages/eval/README.zh-CN.md) |
| 测试目录、测试文件和 Electron 端到端测试 | [测试原则](testing.zh-CN.md)，`tests/e2e/` 另加载[端到端指南](../tests/e2e/README.zh-CN.md) |
| CSS | [样式](styling.zh-CN.md) |
| 源码入口、共享 IPC、渲染端 API、架构检查 | [设计](design.zh-CN.md) |
| 根指令、项目技能、Claude 钩子与设置、`docs/agent-guide.md` 和 `docs/agent-context-*` | 本指南和工作指南 |

匹配结果可叠加。钩子仅注入英文原文。按非空会话 ID、真实仓库根路径、文档路径与内容哈希去重，命中时发送完整内容，标记写入系统临时目录，不改源码与授权。没有会话 ID 时不去重。直接读取文档会跳过自身副本，考虑到可能只读取部分内容，不将整篇标为已发送。编辑时仍可获取指引。

## 手动加载

`PreToolUse` 的结果供下一次模型请求使用，不能改变已发出的编辑。使用 Shell、Codex 或未启用钩子、未发现指令时，编辑前先按任务链接读取。此注册只配置 Claude，保留各客户端原有信任和权限控制。

技能发现失败时直接打开[前端技能](../.agents/skills/mico-frontend/SKILL.md)或[自顶向下重构技能](../.agents/skills/top-down-refactor/SKILL.md)。Claude 别名位于 `.claude/skills/`。仅在相关设计任务中访问外部 UI 参考。

## 验证

运行 `pnpm exec vitest run scripts/lint/agent-context.test.mjs` 验证子进程路由、路径边界、去重和完整输出，运行 `pnpm eval --suite harness-lint` 做本地静态检查。实际客户端注入需按[独立会话检查](agent-context-audit.zh-CN.md#独立检查)验证。改动代码后再执行[项目验证](agent-guide.zh-CN.md#验证)。
