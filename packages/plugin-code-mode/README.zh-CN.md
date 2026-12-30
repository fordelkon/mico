# @mico/plugin-code-mode

[English](README.md) · [ADR-010](../../docs/adr/010-minimal-agent-kernel-and-plugins.zh-CN.md) · [RunCode 架构](../../docs/architecture/tools-skills-mcp.zh-CN.md#runcode) · [形式化验证](../../docs/architecture/evaluation-and-verification.zh-CN.md#形式化验证tla)

这个包物理持有 Mico 的 Code Mode 执行与事务性多文件编辑子系统：QuickJS-WASM 工作线程池、按纪元无状态审批重放、TypeScript 类型剥离与强类型 SDK 生成、嵌套工具派发、`RunCode` 以及事务性 `PlanEdits` / `ApplyEditPlan`。它独占 `quickjs-emscripten`（另含 `zod`）、Electron `code-mode-worker` 入口（[`src/sandbox/worker-entry.ts`](src/sandbox/worker-entry.ts)）以及两个 `CodeMode*` TLA+ 模型，仅依赖 `@mico/coding-agent`、`@mico/agent-core`、`@mico/ai-providers` 与 `@mico/protocol`——零跨插件导入，零 `@mico/agent-runtime` 导入。

## 入口选型

| [公开导出](src/index.ts) | 用途 | 职责 |
| --- | --- | --- |
| [`createCodeModePlugin`](src/plugin.ts) | 面向内核的插件，注册 `PlanEdits` / `ApplyEditPlan` 并管理工作池释放 | 默认注册编辑计划工具（`editPlan: false` 可关闭）、注入提示片段，并在 `onDispose()` 中排空并销毁自持的 `QuickJsWarmWorkerPool`。 |
| [`createRunCodeTool`](src/tools/run-code-tool.ts) / [`createStepApprovalBridge`](src/tools/run-code-tool.ts) | 基于沙箱执行器与审批宿主构造 `RunCode` 工具 | 完成 TypeScript 剥离、SDK 绑定、失败关闭审批重放、单调 IFC 污点跟踪与大输出落盘。 |
| [`createEditPlanTools`](src/tools/edit-plan-tools.ts) / [`planCodeModeEdits`](src/tools/edit-plan/planner.ts) / [`applyCodeModeEditPlan`](src/tools/edit-plan/applier.ts) | 多文件干跑计划（`PlanEdits`）与原子 CAS 提交（`ApplyEditPlan`） | 由 [`CodeModeEditPlanStore`](src/tools/edit-plan/store.ts) 保存计划；支持宿主注入可选的 `checkSyntax` 与 `fileOperations`。 |
| [`QuickJsWarmWorkerPool`](src/sandbox/worker-pool.ts) / [`WorkerQuickJsCodeExecutor`](src/sandbox/worker-host.ts) / [`QuickJsWasmCodeExecutor`](src/sandbox/executor.ts) | 工作线程（热池或单次）及进程内隔离的 QuickJS-WASM 执行器 | 通过 `SharedArrayBuffer` 中断信号、内存/栈/超时/控制台上限与 [`worker-entry.ts`](src/sandbox/worker-entry.ts) 隔离脚本运行。 |
| [`executeWithApprovalReplay`](src/sandbox/replay-runner.ts) / [`createCodeModeReplayLog`](src/sandbox/replay-runner.ts) | 无状态纪元审批暂停、持久化 `cm_log` 重放与事务性 KV 提交 | 通过 [`CodeModeReplayStorePort`](src/ports/store.ts) 持久化重放日志，仅在成功完成时通过 [`CodeModeStorePort`](src/ports/store.ts) 原子提交缓冲写入。 |
| [`createNestedToolCallRunner`](src/nested-runner.ts) / [`generateCodeModeSdk`](src/sandbox/sdk-generator.ts) / [`stripCodeModeTypeScript`](src/sandbox/ts-stripper.ts) | 嵌套工具调度、BM25 描述符检索与强类型 SDK 声明生成 | 通过 [`dispatch.ts`](src/ports/dispatch.ts) 中的结构化端口（`NestedToolCallRunner`、`CodeModeApprovalPromptHost`）与具体注册表解耦。 |

## 搭配 `createSession` 使用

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

需要向模型暴露 `RunCode` 的宿主可基于 [`dispatch.ts`](src/ports/dispatch.ts) 组合 [`createRunCodeTool`](src/tools/run-code-tool.ts)、[`createNestedToolCallRunner`](src/nested-runner.ts)、[`QuickJsWarmWorkerPool`](src/sandbox/worker-pool.ts) 与 [`createStepApprovalBridge`](src/tools/run-code-tool.ts)。未安装此插件或未实例化执行器时不会分配任何 QuickJS 工作线程或 WASM 运行时。

## 边界与不变量

- **QuickJS 工作线程隔离。** 脚本在 QuickJS-WASM 工作线程（[`worker-host.ts`](src/sandbox/worker-host.ts) / [`worker-entry.ts`](src/sandbox/worker-entry.ts)）中执行，启用原型锁定、确定性前导环境（`seed`、`baseEpochMs`）、`SharedArrayBuffer` 中断标志（[`worker-protocol.ts`](src/sandbox/worker-protocol.ts)）以及有界内存、栈、RPC 调用数、控制台与挂钟超时。通过宿主注入 `workerEntryPath` / `workerUrl`，Electron ASAR 打包路径不会泄漏进库代码。
- **失败关闭的审批重放。** 当内部调用需要审批时，`executeWithApprovalReplay` 终止当前纪元，在 VM 外完成审批，并在新纪元中依据只追加的 `cm_log` 请求摘要（`computeRpcRequestDigest`）与记录的 `deliverySeq` 回复顺序进行重放；任何非确定性偏离都会抛出 `CodeModeReplayDivergenceError`。分支级 [`CodeModeStorePort`](src/ports/store.ts) 写入（单键上限 64 KiB、最多 64 键、总计 512 KiB）在运行期内缓冲，仅在成功完成时通过 `applyBatch` 原子提交。
- **嵌套授权与污点传播。** `createNestedToolCallRunner` 使用读写锁并发执行只读调用并串行执行变更调用，每次内部调用均经过预检与授权；增减展示给模型的 SDK 声明不会授予额外权限。
- **原子性 `PlanEdits` / `ApplyEditPlan`。** `planCodeModeEdits` 在不写盘的前提下生成 `planHash`。`applyCodeModeEditPlan` 对缺失、过期或已消费的计划直接失败关闭，按规范路径排序加锁以避免死锁，写盘前重新校验受保护路径（`allowProtectedPaths` 默认 `false`）与实时内容哈希，失败时依据写前原始字节备份（或可选 shadow-git 快照）自动回滚。
- **TLA+ 形式化模型。** [`CodeModeApprovalReplay.tla`](models/CodeModeApprovalReplay.tla) 验证无状态纪元重放、修改参数后的审批、单调 IFC 污点传播，以及暂停/拒绝时绝不产生脏存储写入；[`CodeModeReplyOrder.tla`](models/CodeModeReplyOrder.tla) 验证并发 RPC 重放时的 `deliverySeq` 因果回复顺序。

## 验证

运行 `pnpm --filter @mico/plugin-code-mode test`、`pnpm --filter @mico/plugin-code-mode typecheck` 与 `pnpm run verify:tla`（检查 [`CodeModeApprovalReplay.tla`](models/CodeModeApprovalReplay.tla) 与 [`CodeModeReplyOrder.tla`](models/CodeModeReplyOrder.tla)）。
