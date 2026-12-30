# @mico/plugin-subagents

[简体中文](README.zh-CN.md) · [ADR-010](../../docs/adr/010-minimal-agent-kernel-and-plugins.md) · [Subagent orchestration](../../docs/architecture/tools-skills-mcp.md#subagent-orchestration) · [Formal verification](../../docs/architecture/evaluation-and-verification.md#formal-verification-tla)

This package physically owns Mico's subagent delegation, workspace isolation, and multi-worker orchestration engine: the recursive `createSession()` plugin, `orchestration/*` coordinator/runner/mailbox/budget/compaction stack, isolated workspace primitives (`WorktreePool`, `executePatchTransaction`, `FileLeaseRegistry`), DAG task-graph tools, and all four `Subagent*` / `WorktreeMergeGate` TLA+ models. It carries **zero heavy runtime dependencies** (pure TypeScript + `zod`) and depends only on `@mico/coding-agent`, `@mico/agent-core`, `@mico/ai-providers`, and `@mico/protocol` — with zero cross-plugin or `@mico/agent-runtime` imports.

## Entry points

| [Public export](src/index.ts) | Use it for | Ownership |
| --- | --- | --- |
| [`createSubagentsPlugin`](src/plugin.ts) | Minimal kernel plugin registering `SpawnSubagent` over recursive `createSession()` | Spawns role-attenuated child sessions (`explorer`/`reviewer` readonly, `implementer` minimal), enforces `maxConcurrent`/`maxSteps`, and disposes children on teardown. |
| [`SubagentCoordinator`](src/orchestration/coordinator.ts) / [`createSubagentTools`](src/orchestration/tools.ts) | Multi-worker delegation (`SpawnAgent`, `SendAgent`, `WaitAgents`, `StopAgent`), fork staggering, and shared coordination | Manages foreground/background runs, [`WorkerMailbox`](src/orchestration/worker-mailbox.ts), [`AgentCoordination`](src/orchestration/agent-coordination.ts), [`SubagentBudgetGuard`](src/orchestration/budget-guard.ts), and [`InMemorySubagentRunStore`](src/orchestration/memory-store.ts). |
| [`runUnifiedSubagent`](src/orchestration/runner.ts) / [`runWritableSubagent`](src/orchestration/writable-runner.ts) | Worker turn runner, compaction, premise verification, and isolated worktree execution | Runs child turns with [`maybeCompactSubagentHistory`](src/orchestration/compaction.ts), [`validateSubagentPremises`](src/orchestration/premise-guard.ts), and [`mergeRetainedWorktree`](src/orchestration/worktree-review.ts) / [`discardRetainedWorktree`](src/orchestration/worktree-review.ts). |
| [`orchestration/ports.ts`](src/orchestration/ports.ts) | Structural DI ports decoupling orchestration from sibling plugins (`governance`, `context`, `code-mode`) | Declares `SubagentToolRegistry`, `SubagentObservationStore`, `SubagentShellAnalyzer`, `SubagentPrepareTurnInput`, and `SubagentChildRunCodeToolFactory`, plus standalone fallbacks (`createInMemorySubagentObservationStore`, `defaultPrepareSubagentTurnInput`). |
| [`WorktreePool`](src/isolation/worktree-pool/pool.ts) / [`executePatchTransaction`](src/isolation/patch-transaction/transaction.ts) / [`FileLeaseRegistry`](src/isolation/file-leases/registry.ts) | Isolated git worktrees, exclusive file-path leases, bulkhead guards, and verified patch merges | Handles `.worktreeinclude` ([`applyWorktreeInclude`](src/isolation/worktree-pool/worktree-include.ts)), diff inspection ([`inspectWorktreeDiff`](src/isolation/worktree-pool/diff.ts)), merge locking (`withWorkspaceMergeLock`), anti-cheat scanning, and rollback receipts. |
| [`createTaskGraphTools`](src/tools/task-graph-tool.ts) / [`createInMemoryTaskGraphStore`](src/tools/task-graph-tool.ts) | DAG task graph management (`ReadTaskGraph`, `UpdateTaskGraph`) for structured delegation | Validates dependency graphs, computes ready and auto-dispatchable nodes (`getReadyTaskNodes`), and supports optional `verifyEvidence` hooks. |

## Compose with `createSession`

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

## Boundaries and invariants

- **Recursive `createSession()` and monotone attenuation.** [`createSubagentsPlugin`](src/plugin.ts) reuses `@mico/coding-agent`'s `createSession()` rather than duplicating a runner stack. `explorer` and `reviewer` workers receive the `readonly` preset and an attenuated `PolicyGate` that denies mutations even when `parentPolicy` is `'auto-approve'`. In [`SubagentCoordinator`](src/orchestration/coordinator.ts), `resolveChildApprovalMode()` and `MAX_DELEGATION_DEPTH` guarantee children and resumed workers never escalate past parent, role, or stored ceilings.
- **Workspace isolation and transactional merges.** Isolated writable workers acquire exclusive path globs in [`FileLeaseRegistry`](src/isolation/file-leases/registry.ts) (enforced by `createFileLeaseInterceptor` and `createBulkheadGuardInterceptor`) and checkouts from [`WorktreePool`](src/isolation/worktree-pool/pool.ts). [`executePatchTransaction`](src/isolation/patch-transaction/transaction.ts) serializes merges under `withWorkspaceMergeLock`, runs security, anti-cheat, and verification gates, issues canonical `PatchVerdictReceipt` digests, and rolls back automatically on drift or check failure.
- **Structural DI without sibling imports.** [`src/orchestration/ports.ts`](src/orchestration/ports.ts) exposes structural interfaces satisfied directly by host-assembled plugins in `@mico/agent-runtime` without adapters or cross-plugin coupling, alongside kernel-only fallbacks for standalone execution.
- **Formal TLA+ models.** Four colocated specs verify lifecycle, permissions, budgets, and worktree merges:
  - [`SubagentLifecycle.tla`](models/SubagentLifecycle.tla) — delegation depth bounds, active-worker caps, monotone permission inheritance, and shutdown settlement.
  - [`SubagentResumePermissions.tla`](models/SubagentResumePermissions.tla) — resumed worker review never widens previously tightened approval or workspace-write permissions.
  - [`SubagentTurnBudget.tla`](models/SubagentTurnBudget.tla) — atomic batch slot reservation, collision rejection, per-turn charges, and pre-launch refunds.
  - [`WorktreeMergeGate.tla`](models/WorktreeMergeGate.tla) — exclusive file leases, serialized merge lock, drift rejection, and rollback or discard safety across auto and manual modes.

## Verification

Run `pnpm --filter @mico/plugin-subagents test`, `pnpm --filter @mico/plugin-subagents typecheck`, and `pnpm run verify:tla` (checks all four models in [`models/`](models/)).
