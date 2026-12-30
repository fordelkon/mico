# 架构决策记录

[English](README.md)

按要修改的边界找到决策。每条记录指向对应实现及引入或更改决策的提交。

| 编号 | 决策 | 状态 | 相关指南 |
| --- | --- | --- | --- |
| [ADR-001](001-typed-ipc-boundary.zh-CN.md) | 用具名类型化 IPC 隔离渲染端与主进程 | 已采纳 | [桌面宿主](../architecture/desktop-host.zh-CN.md) |
| [ADR-002](002-durable-journal-replay.zh-CN.md) | 在发布前持久化意图与结算，支持回合重放 | 已采纳 | [存储与持久化](../architecture/storage-and-durability.zh-CN.md), [会话运行时](../architecture/session-runtime.zh-CN.md) |
| [ADR-003](003-layered-agent-host.zh-CN.md) | 共用执行层，由桌面宿主提供持久化能力 | 已采纳 | [执行分层](../architecture/layered-harness.zh-CN.md) |
| [ADR-004](004-provider-normalization.zh-CN.md) | 在有界协商下统一模型服务协议 | 已采纳 | [模型服务协议](../architecture/provider-protocols.zh-CN.md) |
| [ADR-005](005-prefix-immutable-context.zh-CN.md) | 保持上下文前缀稳定，仅在安全切点压缩 | 已采纳 | [上下文与记忆](../architecture/context-and-memory.zh-CN.md), [会话运行时](../architecture/session-runtime.zh-CN.md) |
| [ADR-006](006-side-effect-governance.zh-CN.md) | 由宿主管理外部副作用的授权与复验 | 已采纳 | [工具、技能与 MCP](../architecture/tools-skills-mcp.zh-CN.md), [桌面宿主](../architecture/desktop-host.zh-CN.md) |
| [ADR-007](007-sqlite-mvcc-cas-storage.zh-CN.md) | 用 SQLite、MVCC 与 CAS 管理不同持久化数据 | 已采纳 | [存储与持久化](../architecture/storage-and-durability.zh-CN.md) |
| [ADR-008](008-hybrid-retrieval-and-context-folding.zh-CN.md) | 结合混合 BM25 检索与非破坏性上下文折叠 | 已采纳 | [上下文与记忆](../architecture/context-and-memory.zh-CN.md), [工具、技能与 MCP](../architecture/tools-skills-mcp.zh-CN.md) |
| [ADR-009](009-formal-tla-protocol-verification.zh-CN.md) | 把可执行的 TLA+ 模型放在对应模块旁并接入 CI | 已采纳 | [评测与验证](../architecture/evaluation-and-verification.zh-CN.md) |
| [ADR-010](010-minimal-agent-kernel-and-plugins.zh-CN.md) | 拆分 6 概念极简代理内核与 5 个可组合 `@mico/plugin-*` 包 | 已被 [ADR-011](011-unified-coding-agent-and-code-mode.zh-CN.md) 取代 | [执行分层](../architecture/layered-harness.zh-CN.md) |
| [ADR-011](011-unified-coding-agent-and-code-mode.zh-CN.md) | 收敛为 7 包体系：独立的 `@mico/code-mode` 位于统一的 `@mico/coding-agent` 之下 | 已采纳 | [执行分层](../architecture/layered-harness.zh-CN.md), [工具、技能与 MCP](../architecture/tools-skills-mcp.zh-CN.md) |

## 记录格式

记录背景、决策、状态、后果、未采用的方案和证据。后续决策改变结论时，将原记录标为已取代并保留历史。
