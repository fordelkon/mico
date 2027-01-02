# 桌面 AI 宿主

[English](README.md)

[主进程启动](../main.ts)时解析[路径](../desktop/paths.ts)、初始化存储和服务，再创建 [`SessionHost`](session/session-host.ts)。在[注册 IPC](../ipc/register.ts) 前恢复中断的父运行、子代理和活跃目标，并清理过期审批。退出时先等待代理结束，再关闭数据库。

跨模块导入使用各自的 `index.ts`。在 `src/main/ai` 内，由 `session` 组合其他领域，向 [`@mico/coding-agent`](../../../packages/coding-agent/README.zh-CN.md) 的 `CodingAgent` 注入存储和[回合策略](session/agent-policy.ts)。持久化归主进程，传输类型归 [`@mico/protocol`](../../../packages/protocol/src/index.ts)。非会话领域（`memory`、`workspace` 和 `mcp`）直接使用 [`@mico/coding-agent/knowledge`](../../../packages/coding-agent/src/knowledge.ts)，桌面设置（[`system-settings.ts`](../desktop/system-settings.ts)）与代理 IPC 处理器（[`agents.ts`](../ipc/handlers/agents.ts)）使用 [`@mico/coding-agent/sandbox`](../../../packages/coding-agent/src/sandbox.ts)，避免加载回合运行时与 [`@mico/code-mode`](../../../packages/code-mode/README.zh-CN.md)。

| 改动 | 入口 | 后续路径 |
| --- | --- | --- |
| 回合准入、重试或恢复 | [会话](session/index.ts) → [SQLite 存储](session/sqlite-session-store.ts) | [运行](session/runs.ts)、[重放](session/journal/replay.ts)、[未知工具结果](session/tool-recovery.ts) |
| 会话操作、分支或压缩 | [操作](session/session-actions.ts) | [领域存储](session/stores/)、[检查点验证](session/journal/checkpoints.ts) |
| 工具策略或权限提示 | [回合策略](session/agent-policy.ts) | [窗口归属](session/approvals.ts)、[持久化审批](session/durable-approvals/)、[授权与污点](session/authorization-ledger.ts) |
| 双轴权限与持久授权 | [策略](session/agent-policy.ts) | [授权存储](session/stores/approval-grants-repo.ts)、[授权管理与隔离状态](session/session-host.ts) |
| 子代理与工作树 | [子运行存储](session/stores/subagent-runs-repo.ts) | [编排](../../../packages/coding-agent/src/agents/orchestration/)、[工作树管理](session/worktree-manager.ts) |
| 代码模式 | [分支存储与重放](session/stores/code-mode-repo.ts) | [RunCode](../../../packages/coding-agent/src/tools/code-mode/run-code-tool.ts)、[嵌套调用](../../../packages/coding-agent/src/tools/code-mode/nested-runner.ts)、[QuickJS 沙箱](../../../packages/code-mode/README.zh-CN.md) |
| 运行检查与用量 | [诊断](session/diagnostics.ts) | [步骤投影](session/context-projections/)、[辅助模型用量](session/auxiliary-usage.ts)、[全局用量](session/usage.ts) |
| 模型选择或供应商编辑 | [模型](models/index.ts) | [供应商库](models/provider-library.ts)、[编解码](models/provider-library-codec.ts)、[实例缓存](models/provider-cache.ts) |
| 项目选择与技能 | [工作区](workspace/index.ts) | [检查器](workspace/inspector/)、[技能管理](workspace/skill-manager.ts)、[导入](workspace/skill-importer.ts) |
| 持久化记忆 | [记忆](memory/index.ts) | [回合快照](memory/context-snapshot.ts)、[仓储](memory/repository.ts)、[写入](memory/mutations.ts)、[FTS5 预过滤](memory/fts.ts)、[设置 IPC](memory/manage-dispatcher.ts)；共享[治理、证据与召回](../../../packages/coding-agent/src/knowledge/memory/) |
| MCP 发现与派发 | [服务器](mcp/index.ts) | [目录](mcp/catalog.ts)、[连接池](mcp/pool.ts)、[重验](mcp/revalidation.ts)、[传输](mcp/connection.ts) |

`SessionHost.agent` 是共享的 `CodingAgent` 实例。`SessionHost.sessions` 将同一 SQLite 存储的部分操作提供给桌面调用方。审批响应经 `SessionHost.respondToPermission` 处理，只有发起请求的窗口可以确认。定时只读回合无法完成交互式审批。

[桌面宿主](../../../docs/architecture/desktop-host.zh-CN.md) · [存储与恢复](../../../docs/architecture/storage-and-durability.zh-CN.md) · [上下文与记忆](../../../docs/architecture/context-and-memory.zh-CN.md) · [工具与 MCP](../../../docs/architecture/tools-skills-mcp.zh-CN.md)
