# @mico/coding-agent

[English](README.md) · [分层架构](../../docs/architecture/layered-harness.zh-CN.md) · [会话运行时](../../docs/architecture/session-runtime.zh-CN.md) · [交互图](../../docs/diagrams/mico-coding-agent.zh-CN.html)

这个 Node 运行时协调模型调用、工作区工具、审批、上下文与压缩。桌面会话和无头会话共用 [`CodingAgent`](src/runtime/coding-agent.ts) 与[模型循环](../agent-core/README.zh-CN.md)，各自提供存储和审批处理程序。渲染与预加载进程通过 [`@mico/protocol`](../protocol/src/index.ts) 获取共享类型和值。

## 入口选型

| 需求 | 公开入口 | 宿主职责 |
| --- | --- | --- |
| 单个无头会话 | `@mico/coding-agent` 的 [`createAgentSession`](src/presets/create-agent-session.ts) | 传入 provider 和 `cwd`（可为 `null`）。按需开启发现和持久化，结束时调用 `dispose()`。 |
| 桌面或多会话宿主 | `@mico/coding-agent` 的 `CodingAgent` | 提供 [`SessionStore`](src/ports/index.ts)、模型、审批和生命周期管理。参见 [SessionHost](../../src/main/ai/session/session-host.ts)。 |
| 脚本化测试工作区 | `@mico/eval` 的 [`createTestHarness`](../eval/src/test-harness.ts) | 提供可信的测试文件和预设响应。测试工具默认自动批准，结束时调用 `cleanup()`。 |

[包根入口](src/index.ts)导出会话工厂与类型。[内部宿主](src/runtime/agent-host.ts)把 `CodingAgent` 适配为使用 Promise 的 `AgentSession` 接口。[自动分类器](src/governance/policy/auto-classifier/index.ts)有独立入口 `@mico/coding-agent/auto-classifier`。

## 运行无头会话

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createAgentSession } from '@mico/coding-agent'

export async function locateCI(provider: ChatProvider, cwd: string) {
  const session = await createAgentSession({
    provider,
    cwd,
    toolProfile: 'read-only',
    discoverGuidance: true,
    approval: 'deny-all',
    maxSteps: 6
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

`createAgentSession` 默认使用 `approval: 'deny-all'`，会拒绝进入审批回调的请求。普通读取仍可执行。可以通过[工具配置](src/runtime/workspace-tools.ts)进一步限制可用的内置工具。

- 有工作区时，默认的 `minimal` 提供 Read、Write、Edit 和 Bash，`read-only` 提供 Read、Glob 和 Grep，`standard` 合并两组工具，`full` 在所需服务可用时添加更多工具。
- `promptPreset` 默认为 `minimal`。`discoverGuidance` 与 `discoverSkills` 均默认为 `false`，独立于工具配置。`full` 默认启用观察结果句柄。自动摘要需要显式配置 `autoCompaction`。
- `includeTools` 在按名称合并自定义工具之前筛选内置工具，`excludeTools` 也会筛选合并后的工具。[`setActiveTools()`](src/tools/active-tools.ts) 可以在保留缓存声明的同时限制执行。限制权限时还要检查扩展与自定义工具。

## 代码执行与子代理

有工作区的 `full` 会话默认使用 `codeMode: 'hybrid'`，同时提供 [`RunCode`](src/tools/code-mode/run-code-tool.ts) 和常规工具。`off` 关闭 `RunCode`。`code-only` 在启用 `RunCode` 时将外层工具限制为它和可用的 `ReadToolResult`、`FoldContext`。内部调用仍通过[嵌套执行器](src/tools/execution/nested-runner.ts)检查权限。仅改变工具展示无法授予额外权限。

[子代理协调器](src/agents/orchestration/coordinator.ts)提供 `SpawnAgent`、`SendAgent`、`WaitAgents` 和 `StopAgent`。完整无头会话默认使用内存运行记录。用 `subagents: { enabled: false }` 关闭委派。可写任务还需要工作树、文件租约与受支持的沙箱。桌面端在[回合策略](../../src/main/ai/session/agent-policy.ts)中分别设置 `sandboxMode` 和 `approvalMode`。无头会话的 `approval` 配置决定宿主如何回应审批请求。

## 会话生命周期

- 同一时间只运行一次 `prompt()`。`steer()` 在步骤边界追加纠正，`followUp()` 排队发起新回合。返回结果汇总所有已处理回合的步骤、轨迹、用量与事件，文本来自最后一个回合。使用文本前先检查 `aborted`。通过 `subscribe()` 可在请求失败时保留此前的事件。
- `abort()` 和外部取消信号在首次存储刷新期间也有效。`steer()` 会同步拒绝空白、过长或超限的纠正。拒绝的纠正不会自动交给下一轮。
- 可信的同步校验器 `validateResponse(text)` 成功时返回 `null`，失败时返回格式问题。预算允许时可以再用一步纯文本回复修正，第二次失败会使请求失败。不要在回调中放入隐藏评分规则。
- [会话历史](src/session/memory-session-store.ts)默认保存在内存中，设置 `sessionFile` 可以保存 [JSONL 树](src/session/jsonl-session-store.ts)。空闲时，`branch()` 切换重放路径，`compact()` 摘要历史，`checkpointWorkspace()` 将当前叶子与可选的[工作区快照](src/workspace/snapshot.ts)配对。`rewindWorkspace()` 可能覆盖文件。工作区检查点仅在当前会话实例中有效。
- 桌面的 [SQLite 存储](../../src/main/ai/session/sqlite-session-store.ts)在派发前记录意图、副作用前记录开始、发布前记录结算。已开始但结果未知的调用会阻塞重试与压缩，直到[核对结果](../../src/main/ai/session/journal/tool-journal-reconcile.ts)。

## 接入 MCP 工具

为使用 `full` 的工作区会话提供 `mcp`。[工具装配](src/runtime/turn/tool-wiring.ts)使用已保存的目录发现工具。外部调用仍需通过策略检查与审批。参见[桌面设置与限制](../../docs/architecture/session-runtime.zh-CN.md#mcp)、[工具、技能与 MCP](../../docs/architecture/tools-skills-mcp.zh-CN.md) 和[上下文与记忆](../../docs/architecture/context-and-memory.zh-CN.md)。

## 验证

运行 `pnpm --filter @mico/coding-agent test` 和 `pnpm --filter @mico/coding-agent typecheck`。涉及测试宿主时，另见[评测与验证](../../docs/architecture/evaluation-and-verification.zh-CN.md)。
