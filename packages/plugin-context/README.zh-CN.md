# @mico/plugin-context

[English](README.md) · [ADR-010](../../docs/adr/010-minimal-agent-kernel-and-plugins.zh-CN.md) · [上下文与记忆](../../docs/architecture/context-and-memory.zh-CN.md) · [评测与验证](../../docs/architecture/evaluation-and-verification.zh-CN.md)

这个插件物理持有 Mico 的观察生命周期、多阶段工作视图压缩、世界状态投影、确定性验证子系统以及前沿扩展（Frontier Harness Extensions）。运行时仅使用纯 TypeScript 与 `zod`（零 QuickJS、MXC 或 YAML 依赖），并严格仅依赖 [`@mico/coding-agent`](../coding-agent/README.zh-CN.md)、[`@mico/agent-core`](../agent-core/README.zh-CN.md)、[`@mico/ai-providers`](../ai-providers/README.zh-CN.md) 与 [`@mico/protocol`](../protocol/README.zh-CN.md)，不存在任何跨插件导入或 `@mico/agent-runtime` 导入。

## 入口选型

| [公开导出](src/index.ts) | 用途 | 职责 |
| --- | --- | --- |
| [`createContextPlugin`](src/plugin.ts) / [`observationsStateKey`](src/plugin.ts) | 面向 `createSession` 的可组合上下文插件 | 注册 `ReadToolResult`，在 `onAfterToolResult` 中溢写并压缩冗长的 `Bash`/`Grep` 输出，并可选通过 `adaptLegacyExtension` 挂载前沿扩展。 |
| [`TurnObservations`](src/observations/observations.ts)、[`crushLogOrDiffObservation`](src/observations/log-crusher.ts)、[`crushStructuredJsonObservation`](src/observations/smart-crusher.ts)、[`computeFoldableSpans`](src/observations/foldable-spans.ts)、[`computeYoungDalyOptimalInterval`](src/observations/young-daly.ts) | 观察句柄、确定性压缩与折叠区间 | 内容寻址观察存储（支持可选 `ObservationBackingStore`）、日志与结构化 JSON 压缩器、可折叠探索区间与 Young-Daly 检查点间隔计算。 |
| [`createReadToolResult`](src/tools/read-tool-result.ts)、[`createFoldContextTool`](src/tools/fold-context-tool.ts)、[`createTaskProgressTools`](src/tools/task-progress-tool.ts) | 观察检索、上下文折叠与 PlanFence 任务交接 | 构建 `ReadToolResult`、`FoldContext` 与 `ReadTaskProgress` / `RECORD_TASK_PROGRESS` 工具，以及 `evaluatePlanFenceBeforeAction`。 |
| [`prepareTurnInput`](src/context/provider-input.ts) / [`estimateTurnInput`](src/context/provider-input.ts)、[`enforceBudgetAndArchive`](src/context/compression/budget-projection.ts)、[`appendRuntimeMeter`](src/context/optional-input.ts)、[`ReplayAnchors`](src/context/replay-anchors.ts) | 工作视图压缩与 Provider 输入投影 | 运行 4 阶段 `compression/*` 管线（`ingest-caps`、`sawtooth-eviction`、`snip-and-archive`、`tool-shortener`、`budget-projection`）、瞬态运行时计量器与重放锚点清理。 |
| [`ContextBuilder`](src/context/context-builder.ts) / [`buildContextProjectionSnapshot`](src/context/context-builder.ts)、[`buildProjectionBlocks`](src/context/world-state/projection-diff.ts)、[`ProjectionTraceCollector`](src/context/world-state/trace-collector.ts) | Ring 标记上下文投影与步间差异 | 基于 `world-state/*` 生成世界状态快照、Anthropic/Responses 传输帧分析、步间差异、预览文本与分片变换轨迹。 |
| [`buildVerdictReceipt`](src/verification/receipt.ts) / [`verifyVerdictReceipt`](src/verification/receipt.ts)、[`scanAddedAntiCheatViolations`](src/verification/anti-cheat.ts)、[`findBrokenFileLineCitations`](src/verification/citation-check.ts) | 确定性验证子系统（9 个模块） | 验收凭据、反作弊扫描器、文件行号引用校验、预期检查、行差异、锁定测试保护、震荡检测与工作区哈希（`verification/*`）。 |
| [`createFrontierHarnessExtensions`](src/extensions/frontier.ts) 与 [`extensions/*`](src/extensions/index.ts) | 可选前沿扩展集（10 个模块） | 组合 `local-context-snapshot`、`reasoning-sandwich`、`edit-feedback`、`verification-gate` 与 `spec-critic` 及其共享路径、会话键和命令辅助模块。 |

## 与 `createSession` 组合

```ts
import type { ChatProvider } from '@mico/ai-providers'
import { createSession } from '@mico/coding-agent'
import { createContextPlugin } from '@mico/plugin-context'

export async function runVerifiedSession(provider: ChatProvider, cwd: string) {
  const session = await createSession({
    provider,
    cwd,
    plugins: [
      createContextPlugin({
        crushThresholdChars: 8_192,
        frontier: { verificationGate: { maxUnverifiedNudges: 1 } }
      })
    ]
  })
  try {
    return await session.prompt('Fix the failing unit test and verify the result.')
  } finally {
    await session.dispose()
  }
}
```

`ContextPluginOptions` 接受 `backingStore`（可选持久化 `ObservationBackingStore`）、`crushThresholdChars`（默认 `8_192`）与 `frontier`（`FrontierHarnessExtensionOptions | false`）。

## 边界与不变量

- **观察存储与溢写压缩**：[`TurnObservations`](src/observations/observations.ts) 将溢写输出存于 24 位十六进制句柄后，并支持只读预算估算分支（`forkForEstimate`）。`createContextPlugin` 仅对超过 `crushThresholdChars` 的非错误 `Bash`/`Grep` 输出执行日志压缩，完整原文仍可通过 `ReadToolResult` 精确检索。
- **非破坏式压缩管线**：[`prepareTurnInput`](src/context/provider-input.ts) 依次经由 `compression/*`（[`snip-and-archive.ts`](src/context/compression/snip-and-archive.ts)、[`ingest-caps.ts`](src/context/compression/ingest-caps.ts)、[`sawtooth-eviction.ts`](src/context/compression/sawtooth-eviction.ts)、[`budget-projection.ts`](src/context/compression/budget-projection.ts)、[`tool-shortener.ts`](src/context/compression/tool-shortener.ts)）将已接受历史投影为请求视图，不修改持久化日志行。
- **世界状态投影**：[`ContextBuilder`](src/context/context-builder.ts) 与 `world-state/*`（[`ring-taggers.ts`](src/context/world-state/ring-taggers.ts)、[`projection-blocks.ts`](src/context/world-state/projection-blocks.ts)、[`projection-diff.ts`](src/context/world-state/projection-diff.ts)、[`artifact-preview.ts`](src/context/world-state/artifact-preview.ts)、[`trace-collector.ts`](src/context/world-state/trace-collector.ts)）独立于模型循环生成结构化投影快照与步间差异。
- **结构化插件解耦**：[`task-progress-tool.ts`](src/tools/task-progress-tool.ts) 通过结构化端口 `TaskProgressMemoryChecker` / `PlanFenceMemoryRevisionChecker` 校验记忆版本依赖，不导入 `@mico/plugin-knowledge`；验证感知型扩展通过可选的 [`VerificationShellAnalyzer`](src/extensions/verification-command.ts) 解耦，不导入 `@mico/plugin-governance`。
- **验证与前沿扩展独立性**：全部 9 个 `verification/*` 模块（[`anti-cheat.ts`](src/verification/anti-cheat.ts)、[`anti-cheat-scanners.ts`](src/verification/anti-cheat-scanners.ts)、[`citation-check.ts`](src/verification/citation-check.ts)、[`expected-checks.ts`](src/verification/expected-checks.ts)、[`line-diff.ts`](src/verification/line-diff.ts)、[`locked-tests.ts`](src/verification/locked-tests.ts)、[`oscillation-detector.ts`](src/verification/oscillation-detector.ts)、[`receipt.ts`](src/verification/receipt.ts)、[`workspace-hash.ts`](src/verification/workspace-hash.ts)）与全部 10 个 `extensions/*` 模块均可独立运行；[`createFrontierHarnessExtensions`](src/extensions/frontier.ts) 统一将 `shellAnalyzer` 透传给 `reasoningSandwich`、`verificationGate` 与 `specCritic`。

## 验证

运行 `pnpm --filter @mico/plugin-context test` 与 `pnpm --filter @mico/plugin-context typecheck`。
