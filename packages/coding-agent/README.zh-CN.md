# @mico/coding-agent

[English](README.md) · [分层架构](../../docs/architecture/layered-harness.zh-CN.md) · [会话运行时](../../docs/architecture/session-runtime.zh-CN.md) · [交互图](../../docs/diagrams/mico-coding-agent.zh-CN.html)

这个 Node 运行时协调模型调用、工作区工具、审批、上下文与压缩。桌面会话和无头会话共用 [`CodingAgent`](src/runtime/coding-agent.ts) 与[模型循环](../agent-core/README.zh-CN.md)，各自提供存储和审批处理程序。渲染与预加载进程通过 [`@mico/protocol`](../protocol/src/index.ts) 获取共享类型和值。

## 入口选型

| 需求 | 公开入口 | 宿主职责 |
| --- | --- | --- |
| 单个无头会话 | `@mico/coding-agent` 的 [`createAgentSession`](src/presets/create-agent-session.ts) | 传入 provider 和 `cwd`（可为 `null`）。按需开启发现和持久化，结束时调用 `dispose()`。 |
| 桌面或多会话宿主 | `@mico/coding-agent` 的 `CodingAgent` | 提供 [`SessionStore`](src/ports/index.ts)、模型、审批和生命周期管理。参见 [SessionHost](../../src/main/ai/session/session-host.ts)。 |
| 脚本化测试工作区 | `@mico/coding-agent/testing` 的 [`createTestHarness`](src/testing.ts) | 提供可信的测试文件和预设响应。测试工具默认自动批准，结束时调用 `cleanup()`。 |

[会话工厂](src/presets/create-agent-session.ts)将 `CodingAgent` 与内存存储装配为 [`AgentSession`](src/runtime/agent-session.ts)。[自动分类器](src/governance/policy/auto-classifier/index.ts)有独立入口 `@mico/coding-agent/auto-classifier`。

## 运行无头会话

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createAgentSession } from '@mico/coding-agent'

export async function locateCI(provider: ChatProvider, cwd: string) {
  const session = await createAgentSession({
    provider,
    cwd,
    tools: { profile: 'read-only' },
    context: { discoverGuidance: true },
    policy: { approval: 'deny-all' },
    limits: { maxSteps: 6 }
  })
  try {
    const result = await session.prompt('Locate the CI configuration and cite its checks.')
    if (result.aborted) return null
    return result.text
  } finally {
    await session.dispose()
  }
}
```

[`SessionOptions`](src/presets/session-options.ts) 只要求传入 `provider` 与 `cwd`。按需设置 `tools`、`policy`、`limits`、`context`、`storage` 和 `subagents`。`limits.maxDurationMs` 只计算活动时间，重叠的审批等待只扣除一次。

`createAgentSession` 默认使用 `policy.approval` = `'deny-all'`，会拒绝进入审批回调的请求。普通读取仍可执行。可以通过[工具配置](src/runtime/workspace-tools.ts)进一步限制可用的内置工具。

- 有工作区时，默认的 `minimal` 提供 Read、Write、Edit 和 Bash，`read-only` 提供 Read、Glob 和 Grep，`standard` 合并两组工具，`full` 在所需服务可用时添加更多工具。
- `context.promptPreset` 默认为 `minimal`。`context.discoverGuidance` 与 `context.discoverSkills` 均默认为 `false`，独立于工具配置。`full` 默认启用观察结果句柄。自动摘要需要显式配置 `context.autoCompaction`。
- `tools.includeTools` 在按名称合并自定义工具之前筛选内置工具，`tools.excludeTools` 也会筛选合并后的工具。[`tools.setActive()`](src/tools/active-tools.ts) 可以在保留缓存声明的同时限制执行。限制权限时还要检查扩展与自定义工具。

## 代码执行与子代理

有工作区的 `full` 会话默认使用 `tools.codeMode` = `'hybrid'`，同时提供 [`RunCode`](src/tools/code-mode/run-code-tool.ts) 和常规工具。`off` 关闭 `RunCode`。`code-only` 在启用 `RunCode` 时将外层工具限制为它和可用的 `ReadToolResult`、`FoldContext`。内部调用仍通过[嵌套执行器](src/tools/execution/nested-runner.ts)检查权限。仅改变工具展示无法授予额外权限。

[子代理协调器](src/agents/orchestration/coordinator.ts)提供 `SpawnAgent`、`SendAgent`、`WaitAgents` 和 `StopAgent`。完整无头会话默认使用内存运行记录。用 `subagents: { enabled: false }` 关闭委派。在可直接使用这些工具时，设置 `subagents: { managedDelegation: true, coordination: true }` 可启用[子代理协作](../../docs/architecture/tools-skills-mcp.zh-CN.md#子代理编排)，支持交互式问答与共享发现。

可写子代理可以直接编辑共享工作区。隔离执行需要工作树池与受支持的沙箱。桌面端在[回合策略](../../src/main/ai/session/agent-policy.ts)中分别设置 `sandboxMode` 和 `approvalMode`。无头会话的 `policy.approval` 配置决定宿主如何回应审批请求。

## 会话生命周期

每条用户输入开启一个回合。重试保留回合 ID，并为新的执行分配独立 ID。每一步记录一次模型响应和按原始顺序排列的工具调用。通过 `session.history.messages()` 读取重放消息，或用 `storage: { messages }` 将可信历史复制到新会话。`session.history.tree` 提供只读导航，`session.workspace` 管理文件检查点。

- 同一时间只运行一次 `prompt()`。`steer()` 在步骤边界追加纠正，`followUp()` 排队发起新回合。`PromptResult` 汇总所有已处理回合的步骤、轨迹、用量与事件，文本来自最后一个回合。使用文本前先检查 `aborted`。通过 `subscribe()` 可在请求失败时保留此前的事件。
- `tools.list()` 在首次注册前提供预览，之后使用同步后的实际工具列表。模型缓存的声明可能仍包含已停用工具。执行时会再次检查权限。
- `abort()` 和外部取消信号在首次存储刷新期间也有效。`steer()` 会同步拒绝空白、过长或超限的纠正。拒绝的纠正不会自动交给下一轮。 再次发送前等待 `session.abort()` 完成。
- 可信的同步校验器 `validateResponse(text)` 成功时返回 `null`，失败时返回格式问题。预算允许时可以再用一步纯文本回复修正，第二次失败会使请求失败。不要在回调中放入隐藏评分规则。
- [会话历史](src/session/memory-session-store.ts)默认保存在内存中，设置 `storage.sessionFile` 可以保存 [JSONL 树](src/session/jsonl-session-store.ts)。空闲时，`history.branch()` 切换重放路径，`history.compact()` 摘要历史，`workspace.checkpoint()` 将当前叶子与可选的[工作区快照](src/workspace/snapshot.ts)配对。`workspace.rewind()` 可能覆盖文件。工作区检查点仅在当前会话实例中有效。 `history.tree` 返回只读导航视图。修改返回的条目不会改变历史。
- 桌面的 [SQLite 存储](../../src/main/ai/session/sqlite-session-store.ts)在派发前记录意图、副作用前记录开始、发布前记录结算。已开始但结果未知的调用会阻塞重试与压缩，直到[核对结果](../../src/main/ai/session/journal/tool-journal-reconcile.ts)。

## 接入 MCP 工具

为使用 `full` 的工作区会话提供 `mcp`。[工具装配](src/runtime/turn/tool-wiring.ts)使用已保存的目录发现工具。外部调用仍需通过策略检查与审批。参见[桌面设置与限制](../../docs/architecture/session-runtime.zh-CN.md#mcp)、[工具、技能与 MCP](../../docs/architecture/tools-skills-mcp.zh-CN.md) 和[上下文与记忆](../../docs/architecture/context-and-memory.zh-CN.md)。

## 验证

运行 `pnpm --filter @mico/coding-agent test` 和 `pnpm --filter @mico/coding-agent typecheck`。涉及测试宿主时，另见[评测与验证](../../docs/architecture/evaluation-and-verification.zh-CN.md)。
