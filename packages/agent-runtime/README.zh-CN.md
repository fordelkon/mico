# @mico/agent-runtime

[English](README.md) · [ADR-010](../../docs/adr/010-minimal-agent-kernel-and-plugins.zh-CN.md) · [分层架构](../../docs/architecture/layered-harness.zh-CN.md) · [会话运行时](../../docs/architecture/session-runtime.zh-CN.md)

这个包是位于 [`@mico/coding-agent`](../coding-agent/README.zh-CN.md) 与全部 5 个 `@mico/plugin-*` 包（`plugin-governance`、`plugin-code-mode`、`plugin-context`、`plugin-knowledge`、`plugin-subagents`）之上的顶层开箱即用装配层，面向桌面端 [`SessionHost`](../../src/main/ai/session/session-host.ts) 与 [`@mico/eval`](../eval/README.zh-CN.md)。它不含任何直接重型运行时依赖（仅依赖工作区包与 `zod`；QuickJS、MXC 与 YAML 仍隔离在各自所属插件中），且不含任何镜像领域目录（`context/`、`tools/`、`extensions/`、`workspace/`、`governance/`、`agents/`、`kernel/`）。

## 入口选型

| [公开导出](src/index.ts) | 用途 | 职责 |
| --- | --- | --- |
| [`createAgentSession`](src/presets/create-agent-session.ts) / [`AgentSession`](src/runtime/agent-session.ts) | 开箱即用无头会话 | 将 `CodingAgent` 与 `InMemorySessionStore`（设置 `storage.sessionFile` 时为 `JsonlSessionStore`）组装为会话；接受 [`SessionOptions`](src/presets/session-options.ts)，默认 `policy.approval` 为 `'deny-all'`，结束时调用 `dispose()`。 |
| [`CodingAgent`](src/runtime/coding-agent.ts) | 桌面端与自定义多会话运行时宿主 | 基于注入的 [`SessionStore`](src/ports/index.ts) 协调回合准入、途中纠正、排队续问、自动/手动压缩、子代理控制与标题生成。 |
| [`WorktreePool`](src/bridges/index.ts)、[`createFrontierHarnessExtensions`](src/bridges/index.ts)、[`createSpecCriticExtension`](src/bridges/index.ts)、[`createWorktreeWorkerBashOperations`](src/bridges/index.ts)、[`assertWritableWorkerSandboxSupported`](src/bridges/index.ts)、[`createPatchVerifyCommandRunner`](src/bridges/index.ts) | 跨插件依赖注入桥接（[`bridges/index.ts`](src/bridges/index.ts)） | 统一接线治理插件的 shell/IFC/沙箱后端、知识插件的 YAML 语法校验、上下文插件的观察/凭据/反作弊扫描器、Code Mode 子代理 `RunCode` / 编辑计划及子代理隔离能力。 |
| [`createWorkspaceTools`](src/runtime/workspace-tools.ts) | 按配置档组装工作区工具 | 按 `minimal`、`read-only`、`standard`、`full` 组合核心工具、Code Mode、MCP、记忆、技能、观察与子代理委派工具。 |
| [`ports/*`](src/ports/index.ts) 与 [`thread-store.ts`](src/ports/thread-store.ts) | 持久化宿主存储契约 | 定义 `SessionStore`、`TurnRunHandle`、`PendingTurnContext`、`ProviderUserMessage`，并重导出治理、Code Mode 与子代理存储端口。 |
| [`ModelSelection`](src/models/model-selection.ts) / [`ModelSelectionError`](src/models/model-selection.ts)、[`restoreInterruptedReply`](src/presentation/display.ts)、[`toStoredToolTrace`](src/presentation/tool-trace-presentation.ts) | 模型选择与展示/轨迹映射 | 规范化模型配置选择（`models/*`），并将已结算或中断的工具轨迹转换为界面与存储载荷（`presentation/*`）。 |
| [`createTestHarness`](src/testing.ts) / [`createKernelTestHarness`](../coding-agent/src/testing.ts)（`@mico/agent-runtime/testing`） | 脚本化测试工作区 | 前者运行 `createAgentSession`，后者运行 `createSession`。两者都默认自动批准，仅用于可信测试夹具。结束时调用 `cleanup()`。 |

## 运行开箱即用会话

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createAgentSession } from '@mico/agent-runtime'

export async function inspectWorkspace(provider: ChatProvider, cwd: string) {
  const session = await createAgentSession({
    provider,
    cwd,
    tools: { profile: 'read-only' },
    policy: { approval: 'deny-all' },
    limits: { maxSteps: 6 }
  })
  try {
    const result = await session.prompt('Summarize the workspace packages and test scripts.')
    return result.aborted ? null : result.text
  } finally {
    await session.dispose()
  }
}
```

## 边界与不变量

- **纯装配职责边界**：仅持有顶层编排代码（`runtime/*`、`presets/*`、`models/*`、`presentation/*`、[`title-instructions.ts`](src/prompt/title-instructions.ts)、[`memory-session-store.ts`](src/session/memory-session-store.ts)、[`thread-store.ts`](src/ports/thread-store.ts) 与 [`bridges/index.ts`](src/bridges/index.ts)）以及 `tests/` 下的跨插件集成测试（例如 [`protocol.test.ts`](tests/tools/protocol.test.ts)、[`orchestration.test.ts`](tests/agents/orchestration/orchestration.test.ts) 与 [`worktree-pool.test.ts`](tests/agents/isolation/worktree-pool.test.ts)）。所有领域实现仍归属 `@mico/coding-agent` 与 5 个 `@mico/plugin-*` 包。
- [跨插件组装模块](src/bridges/index.ts)连接五个能力包，插件之间无需相互导入。[Code Mode 绑定](src/bridges/code-mode.ts)从同一个注册表生成 SDK 目录，处理审批和嵌套调度。子代理需要独立绑定，创建失败时无法使用父代理的 `RunCode`。
- [无头会话](src/presets/create-agent-session.ts)默认使用 `policy.approval: 'deny-all'`，通过 [InMemorySessionStore](src/session/memory-session-store.ts) 管理回合。设置 `storage.sessionFile` 可额外将会话树保存为 JSONL。
- **回合准入与队列形式化模型**：在 `models/` 下就近维护 4 个 TLA+ 模型：[`CompactionTurnAdmission.tla`](models/CompactionTurnAdmission.tla)、[`FollowUpQueue.tla`](models/FollowUpQueue.tla)、[`HeadlessTurnAdmission.tla`](models/HeadlessTurnAdmission.tla) 与 [`SteeringQueue.tla`](models/SteeringQueue.tla)（参见[形式化验证（TLA+）](../../docs/architecture/evaluation-and-verification.zh-CN.md#形式化验证tla)）。

## 验证

运行 `pnpm --filter @mico/agent-runtime test`、`pnpm --filter @mico/agent-runtime typecheck` 与 `pnpm run verify:tla`。
