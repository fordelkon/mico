# @mico/plugin-subagents

[English](README.md) · [ADR-010](../../docs/adr/010-minimal-agent-kernel-and-plugins.zh-CN.md) · [子代理编排](../../docs/architecture/tools-skills-mcp.zh-CN.md#子代理编排) · [形式化验证](../../docs/architecture/evaluation-and-verification.zh-CN.md#形式化验证tla)

这个包物理持有 Mico 的子代理委派、工作区隔离与多工作进程编排引擎：递归调用 `createSession()` 的内核插件、`orchestration/*` 协调/运行/邮箱/预算/压缩引擎、隔离工作区基础设施（`WorktreePool`、`executePatchTransaction`、`FileLeaseRegistry`）、DAG 任务图工具，以及全部 4 个 `Subagent*` / `WorktreeMergeGate` TLA+ 模型。它**零重型运行时依赖**（纯 TypeScript + `zod`），仅依赖 `@mico/coding-agent`、`@mico/agent-core`、`@mico/ai-providers` 与 `@mico/protocol`——零跨插件导入，零 `@mico/agent-runtime` 导入。

## 入口选型

| [公开导出](src/index.ts) | 用途 | 职责 |
| --- | --- | --- |
| [`createSubagentsPlugin`](src/plugin.ts) | 基于递归 `createSession()` 注册 `SpawnSubagent` 的极简内核插件 | 派生按角色衰减的子会话（`explorer`/`reviewer` 只读，`implementer` 使用 `minimal`），执行 `maxConcurrent`/`maxSteps` 上限，并在销毁时清理子会话。 |
| [`SubagentCoordinator`](src/orchestration/coordinator.ts) / [`createSubagentTools`](src/orchestration/tools.ts) | 多子代理委派（`SpawnAgent`、`SendAgent`、`WaitAgents`、`StopAgent`）、分叉错峰与协作机制 | 管理前后台运行、[`WorkerMailbox`](src/orchestration/worker-mailbox.ts)、[`AgentCoordination`](src/orchestration/agent-coordination.ts)、[`SubagentBudgetGuard`](src/orchestration/budget-guard.ts) 与 [`InMemorySubagentRunStore`](src/orchestration/memory-store.ts)。 |
| [`runUnifiedSubagent`](src/orchestration/runner.ts) / [`runWritableSubagent`](src/orchestration/writable-runner.ts) | 子代理回合执行器、历史压缩、前提校验与隔离工作树执行 | 结合 [`maybeCompactSubagentHistory`](src/orchestration/compaction.ts)、[`validateSubagentPremises`](src/orchestration/premise-guard.ts) 与 [`mergeRetainedWorktree`](src/orchestration/worktree-review.ts) / [`discardRetainedWorktree`](src/orchestration/worktree-review.ts) 驱动子回合。 |
| [`orchestration/ports.ts`](src/orchestration/ports.ts) | 将编排引擎与兄弟插件（`governance`、`context`、`code-mode`）解耦的结构化 DI 端口 | 定义 `SubagentToolRegistry`、`SubagentObservationStore`、`SubagentShellAnalyzer`、`SubagentPrepareTurnInput` 与 `SubagentChildRunCodeToolFactory`，并提供独立兜底实现（`createInMemorySubagentObservationStore`、`defaultPrepareSubagentTurnInput`）。 |
| [`WorktreePool`](src/isolation/worktree-pool/pool.ts) / [`executePatchTransaction`](src/isolation/patch-transaction/transaction.ts) / [`FileLeaseRegistry`](src/isolation/file-leases/registry.ts) | 隔离 Git 工作树、独占文件路径租约、舱壁护栏与带验证的补丁合并 | 处理 `.worktreeinclude`（[`applyWorktreeInclude`](src/isolation/worktree-pool/worktree-include.ts)）、差异检查（[`inspectWorktreeDiff`](src/isolation/worktree-pool/diff.ts)）、合并锁（`withWorkspaceMergeLock`）、防作弊扫描与回滚凭证。 |
| [`createTaskGraphTools`](src/tools/task-graph-tool.ts) / [`createInMemoryTaskGraphStore`](src/tools/task-graph-tool.ts) | 面向多步委派的 DAG 任务图工具（`ReadTaskGraph`、`UpdateTaskGraph`） | 校验依赖关系、计算就绪与可自动派发节点（`getReadyTaskNodes`），并支持可选的 `verifyEvidence` 校验回调。 |

## 搭配 `createSession` 使用

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createSession } from '@mico/coding-agent'
import { createSubagentsPlugin } from '@mico/plugin-subagents'

export async function runWithSubagents(provider: ChatProvider, cwd: string) {
  const session = await createSession({
    provider,
    cwd,
    tools: { preset: 'readonly' },
    policy: 'deny-all',
    plugins: [
      createSubagentsPlugin({
        provider,
        parentPolicy: 'deny-all',
        maxSteps: 8,
        maxConcurrent: 4
      })
    ]
  })
  try {
    return await session.prompt('Use SpawnSubagent to inspect the build scripts.')
  } finally {
    await session.dispose()
  }
}
```

## 边界与不变量

- **递归 `createSession()` 与单调权限衰减。** [`createSubagentsPlugin`](src/plugin.ts) 直接复用 `@mico/coding-agent` 的 `createSession()`，避免维护第二套执行/压缩栈。`explorer` 与 `reviewer` 角色固定使用 `readonly` 工具预设及衰减后的 `PolicyGate`，即使 `parentPolicy` 为 `'auto-approve'` 也会拦截一切写入。在 [`SubagentCoordinator`](src/orchestration/coordinator.ts) 中，`resolveChildApprovalMode()` 与 `MAX_DELEGATION_DEPTH` 保证派生或恢复的子代理绝不突破父级、角色或已保存的权限上限。
- **工作区隔离与事务性合并。** 隔离可写子代理在 [`FileLeaseRegistry`](src/isolation/file-leases/registry.ts) 中获取独占路径租约（由 `createFileLeaseInterceptor` 与 `createBulkheadGuardInterceptor` 强制执行），并从 [`WorktreePool`](src/isolation/worktree-pool/pool.ts) 签出独立工作树。[`executePatchTransaction`](src/isolation/patch-transaction/transaction.ts) 在 `withWorkspaceMergeLock` 串行锁下执行安全、防作弊与验证门禁，签发规范化 `PatchVerdictReceipt` 摘要，并在发生漂移或校验失败时自动回滚。
- **零兄弟插件耦合的结构化 DI。** [`src/orchestration/ports.ts`](src/orchestration/ports.ts) 定义的结构化接口可由 `@mico/agent-runtime` 装配的兄弟插件直接满足，无需适配层，同时内置纯内核兜底实现支持独立运行。
- **TLA+ 形式化模型。** 4 个就近放置的模型分别验证生命周期、恢复权限、回合预算与工作树合并门禁：
  - [`SubagentLifecycle.tla`](models/SubagentLifecycle.tla) — 委派深度上限、活跃并发上限、单调权限继承与停机收尾。
  - [`SubagentResumePermissions.tla`](models/SubagentResumePermissions.tla) — 恢复子代理复核时绝不放宽此前已收紧的审批或工作区写入权限。
  - [`SubagentTurnBudget.tla`](models/SubagentTurnBudget.tla) — 原子批次槽位预留、冲突拒绝、按回合扣费与启动前失败退款。
  - [`WorktreeMergeGate.tla`](models/WorktreeMergeGate.tla) — 自动与人工审查模式下的独占文件租约、串行合并锁、漂移拦截以及回滚/丢弃安全。

## 验证

运行 `pnpm --filter @mico/plugin-subagents test`、`pnpm --filter @mico/plugin-subagents typecheck` 与 `pnpm run verify:tla`（检查 [`models/`](models/) 中的全部 4 个模型）。
