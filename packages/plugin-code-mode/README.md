# @mico/plugin-code-mode

[简体中文](README.zh-CN.md) · [ADR-010](../../docs/adr/010-minimal-agent-kernel-and-plugins.md) · [RunCode architecture](../../docs/architecture/tools-skills-mcp.md#runcode) · [Formal verification](../../docs/architecture/evaluation-and-verification.md#formal-verification-tla)

This package physically owns Mico's Code Mode execution and transactional editing subsystem: the QuickJS-WASM worker pool, stateless-per-epoch approval replay, TypeScript stripping and typed SDK generation, nested tool dispatch, `RunCode`, and transactional `PlanEdits` / `ApplyEditPlan`. It owns `quickjs-emscripten` (plus `zod`), the Electron `code-mode-worker` entrypoint ([`src/sandbox/worker-entry.ts`](src/sandbox/worker-entry.ts)), and both `CodeMode*` TLA+ models. It depends only on `@mico/coding-agent`, `@mico/agent-core`, `@mico/ai-providers`, and `@mico/protocol` — with zero cross-plugin or `@mico/agent-runtime` imports.

## Entry points

| [Public export](src/index.ts) | Use it for | Ownership |
| --- | --- | --- |
| [`createCodeModePlugin`](src/plugin.ts) | Composable kernel plugin registering `PlanEdits` / `ApplyEditPlan` and pool teardown | Registers edit-plan tools (unless `editPlan: false`), adds a prompt section, and drains an owned `QuickJsWarmWorkerPool` in `onDispose()`. |
| [`createRunCodeTool`](src/tools/run-code-tool.ts) / [`createStepApprovalBridge`](src/tools/run-code-tool.ts) | Build the `RunCode` tool over a sandbox executor and approval prompt host | Strips TypeScript, binds generated SDK methods, runs fail-closed approval replay, tracks monotonic IFC taint, and spills large outputs. |
| [`createEditPlanTools`](src/tools/edit-plan-tools.ts) / [`planCodeModeEdits`](src/tools/edit-plan/planner.ts) / [`applyCodeModeEditPlan`](src/tools/edit-plan/applier.ts) | Dry-run multi-file edit planning (`PlanEdits`) and atomic CAS commits (`ApplyEditPlan`) | Backed by [`CodeModeEditPlanStore`](src/tools/edit-plan/store.ts); accepts optional host-injected `checkSyntax` and `fileOperations`. |
| [`QuickJsWarmWorkerPool`](src/sandbox/worker-pool.ts) / [`WorkerQuickJsCodeExecutor`](src/sandbox/worker-host.ts) / [`QuickJsWasmCodeExecutor`](src/sandbox/executor.ts) | Isolated QuickJS-WASM execution in worker threads (pooled or single-run) or in-process | Runs scripts with `SharedArrayBuffer` interrupt signaling, bounded memory/stack/timeout/console limits, and [`worker-entry.ts`](src/sandbox/worker-entry.ts). |
| [`executeWithApprovalReplay`](src/sandbox/replay-runner.ts) / [`createCodeModeReplayLog`](src/sandbox/replay-runner.ts) | Stateless-per-epoch approval pause, durable `cm_log` replay, and transactional KV commits | Persists replay logs via [`CodeModeReplayStorePort`](src/ports/store.ts) and commits buffered [`CodeModeStorePort`](src/ports/store.ts) writes on completion only. |
| [`createNestedToolCallRunner`](src/nested-runner.ts) / [`generateCodeModeSdk`](src/sandbox/sdk-generator.ts) / [`stripCodeModeTypeScript`](src/sandbox/ts-stripper.ts) | Nested tool dispatch, BM25 descriptor search, and typed SDK declaration generation | Decoupled from concrete tool registries via structural ports in [`dispatch.ts`](src/ports/dispatch.ts) (`NestedToolCallRunner`, `CodeModeApprovalPromptHost`). |

## Compose with `createSession`

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createSession } from '@mico/coding-agent'
import { createCodeModePlugin } from '@mico/plugin-code-mode'

export async function runWithCodeMode(provider: ChatProvider, cwd: string) {
  const session = await createSession({
    provider,
    cwd,
    tools: { preset: 'minimal' },
    policy: 'deny-all',
    plugins: [
      createCodeModePlugin({
        editPlan: true,
        allowProtectedPaths: false
      })
    ]
  })
  try {
    return await session.prompt('Dry-run a multi-file rename using PlanEdits.')
  } finally {
    await session.dispose()
  }
}
```

Hosts exposing `RunCode` wire [`createRunCodeTool`](src/tools/run-code-tool.ts) with [`createNestedToolCallRunner`](src/nested-runner.ts), [`QuickJsWarmWorkerPool`](src/sandbox/worker-pool.ts), and [`createStepApprovalBridge`](src/tools/run-code-tool.ts) over [`dispatch.ts`](src/ports/dispatch.ts). Zero QuickJS workers or WASM runtimes are allocated unless this plugin or executor is instantiated.

## Boundaries and invariants

- **QuickJS worker isolation.** Scripts run inside QuickJS-WASM worker threads ([`worker-host.ts`](src/sandbox/worker-host.ts) / [`worker-entry.ts`](src/sandbox/worker-entry.ts)) with prototype lockdown, deterministic prelude (`seed`, `baseEpochMs`), `SharedArrayBuffer` interrupt flags ([`worker-protocol.ts`](src/sandbox/worker-protocol.ts)), and bounded memory, stack, RPC call, console, and wall-clock limits. Host-injected `workerEntryPath` / `workerUrl` keeps Electron ASAR paths out of library code.
- **Fail-closed approval replay.** When an inner call needs approval, `executeWithApprovalReplay` terminates the epoch, prompts outside the VM, and replays a fresh epoch against append-only `cm_log` request digests (`computeRpcRequestDigest`) and recorded `deliverySeq` reply order. Any nondeterministic divergence raises `CodeModeReplayDivergenceError`. Branch-scoped [`CodeModeStorePort`](src/ports/store.ts) writes (max 64 KiB/key, 64 keys, 512 KiB total) buffer per run and commit atomically via `applyBatch` on success only.
- **Nested authorization and taint.** `createNestedToolCallRunner` coordinates concurrent read-only calls and serialized mutating calls under an RW lock while preflighting and authorizing every inner call; changing rendered SDK declarations never grants additional permissions.
- **Atomic `PlanEdits` / `ApplyEditPlan`.** `planCodeModeEdits` computes a `planHash` without mutating disk. `applyCodeModeEditPlan` rejects missing, expired, or consumed plans, locks targets in sorted canonical-path order, revalidates protected paths (`allowProtectedPaths` defaults to `false`) and live content hashes before writing, and rolls back from pre-write byte backups (or optional shadow-git snapshots) on failure.
- **Formal TLA+ models.** [`CodeModeApprovalReplay.tla`](models/CodeModeApprovalReplay.tla) verifies stateless-per-epoch replay, modified-input approval, monotonic IFC taint, and no dirty store writes on pause/deny. [`CodeModeReplyOrder.tla`](models/CodeModeReplyOrder.tla) verifies causal `deliverySeq` reply ordering across concurrent RPC calls during replay.

## Verification

Run `pnpm --filter @mico/plugin-code-mode test`, `pnpm --filter @mico/plugin-code-mode typecheck`, and `pnpm run verify:tla` (checks [`CodeModeApprovalReplay.tla`](models/CodeModeApprovalReplay.tla) and [`CodeModeReplyOrder.tla`](models/CodeModeReplyOrder.tla)).
