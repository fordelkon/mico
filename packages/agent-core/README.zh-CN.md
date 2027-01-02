# @mico/agent-core

[English](README.md) · [代码导览](../../docs/architecture/layered-harness.zh-CN.md#代码导览) · [回合生命周期](../../docs/diagrams/mico-runtime-workflow.zh-CN.html) · [形式化验证](../../docs/architecture/evaluation-and-verification.zh-CN.md#形式化验证tla)

环境无关、策略无关的 L1 模型循环与有界文本生成层，共用[契约](src/contracts/events.ts)、重试、遥测、用量统计与计时原语。两者均通过 [ChatProvider](../ai-providers/README.zh-CN.md) 调用模型，仅依赖 `@mico/ai-providers` 与 `@mico/protocol`——零 Node 内置模块、零 Electron、零 `@mico/coding-agent` 导入。[编程代理框架](../coding-agent/README.zh-CN.md)提供自身的工具注册表、会话运行时和日志。

## 入口选型

| [公开导出](src/index.ts) | 用途 | 职责 |
| --- | --- | --- |
| [`runModelLoop`](src/loop/model-loop.ts) | 基于显式 `ToolExecutionPort`、返回 `AgentRunResult` 的多步模型循环 | 调用方传入 `provider`、`messages`、可选 `registry`、`prepareStep`、`failureGuard`、思考力度与取消信号。单个可选的 `onEvent` 回调统一接收增量流式与生命周期 `AgentEvent` 事件。 |
| [`TextGeneration`](src/text-generation/text-generation.ts) | 不依赖工具的标题、摘要及其他有界文本 | 与模型循环共用 `ModelStepRetry` 与 `streamProviderAttempt` 停顿监控；通过 `dispose()` 取消并 `drain()` 收尾。 |

`runModelLoop` 返回 `AgentRunResult`（包含 `text`、`messages`、`steps`、`toolTraces`、`usage` 与 `stopReason`：`'completed' | 'stopped_by_hook' | 'wrapped_up'`）。

## 核心模块

| 模块 | 职责 |
| --- | --- |
| [`src/loop/model-loop.ts`](src/loop/model-loop.ts) / [`src/loop/assistant-stream.ts`](src/loop/assistant-stream.ts) / [`src/loop/tool-batch.ts`](src/loop/tool-batch.ts) / [`src/loop/tool-call-ids.ts`](src/loop/tool-call-ids.ts) / [`src/loop/types.ts`](src/loop/types.ts) | 多步循环编排（`runModelLoop`）、Provider 流收集（`readAssistantStream`）、步内工具调用 ID 消歧（`StepToolCallIds`）、有序工具批次派发与结算（`prepareToolBatch`）以及循环与钩子契约。 |
| [`src/text-generation/text-generation.ts`](src/text-generation/text-generation.ts) | 独立于 `loop/` 的有界无工具文本生成（`TextGeneration`、`TextGenerationRequest`），强制输出、推理与流分片上限，提供 `dispose()` 取消与 `drain()` 排空。 |
| [`src/retry/model-step-retry.ts`](src/retry/model-step-retry.ts) / [`src/retry/stall-watchdog.ts`](src/retry/stall-watchdog.ts) | `loop/` 与 `text-generation/` 共用的回合级首分片前重试预算（`ModelStepRetry`）与单次尝试首 token/分片间隔停顿看门狗（`streamProviderAttempt`）。 |
| [`src/telemetry/types.ts`](src/telemetry/types.ts) / [`src/telemetry/spans.ts`](src/telemetry/spans.ts) / [`src/telemetry/collector.ts`](src/telemetry/collector.ts) | 不含会话正文的显式 `TelemetryContext` 跨度（`startTurnSpan`、`startModelStepSpan`、`createToolSpanTracker`）、重试上报、失败分类与运行汇总收集器（`createTelemetryCollector`）。 |
| [`src/guards/repeated-tool-failures.ts`](src/guards/repeated-tool-failures.ts) / [`src/guards/tool-request-key.ts`](src/guards/tool-request-key.ts) | 连续与滑动窗口重复失败守卫（`RepeatedToolFailures`、`FailureGuardOptions`）以及规范化工具请求键（`toolRequestKey`、`stableStringify`）。 |
| [`src/contracts/errors.ts`](src/contracts/errors.ts) / [`src/contracts/tools.ts`](src/contracts/tools.ts) / [`src/contracts/events.ts`](src/contracts/events.ts) | 领域错误类（`OutputTokenLimitError`、`StepLimitError`、`ToolLoopError`、`TextGenerationRejected`）、工具派发与轨迹端口（`ToolExecutionPort`、`ToolExecution`、`ToolOutputDelta`）以及生命周期/日志契约（`AgentEvent`、`AgentRunResult`、`ExecutionJournal`、`RetryEvent`）。 |
| [`src/usage/provider-usage.ts`](src/usage/provider-usage.ts) | 纯用量规整、累计聚合（`addProviderUsage`）以及严格可空汇总（`summarizeStepUsages`、`NullableUsageSummary`）。 |
| [`src/timing/abort.ts`](src/timing/abort.ts) / [`src/timing/turn-clock.ts`](src/timing/turn-clock.ts) | 纯叶子中止信号链接/竞态/等待辅助函数，以及区分活跃 `elapsedMs` 与 `pausedMs` 的可暂停回合时钟（`createTurnClock`）。 |

## 步骤顺序

1. **准备。** 循环复制输入历史。每一步之前检查 `maxSteps` 与 `maxDurationMs`，首步之后获取仅含消息的纠正快照（`SteeringSnapshot`）并等待同步或异步的 `prepareStep(context)`（接收 `history`、`toolsAllowed`、`step`、`lastStep` 及循环进度）生成请求视图；`prepareStep` 还可选择返回 `replaceHistory`（例如在回合内压缩后替换工作历史）。只有准备成功后，`steering.apply()` 才会提交已包含的纠正。
2. **流式接收。** 首个分片前出现可重试错误时，[`ModelStepRetry`](src/retry/model-step-retry.ts) 复用已准备的请求。整次运行共享 `maxAttempts - 1` 次重试额度。`maxRetryAfterMs` 限制服务端指定的等待时长。[`stall-watchdog.ts`](src/retry/stall-watchdog.ts) 中的可选 `stepStallTimeoutMs` 监控流创建耗时及分片之间的停顿。收到分片后再发生停顿会结束尝试，不自动重放。
3. **写日志。** [流收集器](src/loop/assistant-stream.ts)保留 provider 和模型来源，并保留可见文本为空的签名推理或已脱敏推理。循环先记录已接受的模型步骤再派发工具。同一步内重复出现的工具调用 ID 经由 [`StepToolCallIds`](src/loop/tool-call-ids.ts) 获得独立标识，原始映射保存在助手消息元数据中。无法区分的交错输入在派发前拒绝。
4. **结算。** [工具批次](src/loop/tool-batch.ts)调用 `ToolExecutionPort.executeBatch({ calls, signal, onOutputDelta, callbacks, pauseTimer })`。宿主在副作用前报告开始。每个结算结果先写日志再通知观察者和界面。批次结束时补发缺失的结算通知，`AgentStep.toolResults` 保持助手提交顺序。
5. **继续或停止。** `onAfterStep` 在 `onEvent` 收到 `step_end` 之后运行，并在上下文中接收 `pendingContinuations`（按 `ContinuationSource` 标记为 `'output_recovery' | 'failure_guard' | 'hook' | 'wrap_up'` 的计划续写）。返回 `{ action: 'stop' }` 以 `'stopped_by_hook'` 结束，返回 `{ action: 'continue', continuationPrompt }` 继续带工具执行，或返回带非空提示的 `{ action: 'wrap_up', continuationPrompt, allowStepOverrun? }` 撤回工具并执行一次无工具收尾步骤（`allowStepOverrun` 默认为 `false`，传入 `true` 可申请超出 `maxSteps` 的一次宽限步骤）。该收尾步骤完成后，`onAfterStep` 作为观察者运行，随后循环以 `stopReason: 'wrapped_up'` 结束。注入的提示会发出 `continuation_injected` 并写入可选日志的 `recordContinuationPrompt`，两者均可附带可选 `source`。缓存中的工具声明可以随 `toolChoice: 'none'` 保留，运行时仍会阻止执行。

## 暂停、用量与嵌套调用

工具请求可通过 `pauseTimer(reason)` 暂停计时，等待审批结束后调用返回的恢复函数。`onAfterStep` 的第三个参数提供相同的暂停能力，适用于保存检查点后等待决定。重叠暂停由 [`createTurnClock`](src/timing/turn-clock.ts) 合并计次，最外层边界发出 `loop_paused` 和 `loop_resumed`。步骤上下文分别报告扣除暂停的 `elapsedMs`、`pausedMs`、累计 `totalUsage` 和按顶层工具结果数累计的 `toolCallsCount`。

`ToolExecution.structuredContent` 可向调用方提供结构化 JSON。嵌套调用通过 `parentToolCallId` 和 `nestedCall` 更新进度，阶段包括 `start`、`delta`、`paused_approval` 和 `end`。嵌套事件不会增加模型步数。

## 失败边界

- 无效、禁用或截断的调用直接以错误结算，不会启动。纯文本遇到 `length` 结束标志时允许续写一次，再超限触发 `OutputTokenLimitError`。
- 正整数 `maxSteps` 与正有限数 `maxDurationMs`（扣除 `pauseTimer` 暂停间隔的活动时间）在需要继续下一步前抛出 `StepLimitError`（`limit: 'steps'` 或 `'time'`）。`onAfterStep` 返回带非空提示的 `{ action: 'wrap_up', continuationPrompt, allowStepOverrun? }` 会执行一次无工具收尾步骤并以 `stopReason: 'wrapped_up'` 结束（即使被输出上限截断也不再续写）；`allowStepOverrun` 默认为 `false`，传入 `true` 可申请超出 `maxSteps` 的一次宽限步骤，但 `maxDurationMs` 仍持续生效。`continuationPrompt` 为空抛出 `RangeError`。
- [重复失败](src/guards/repeated-tool-failures.ts)达到三次时发出警告，五次时禁用工具并在 `maxSteps` 额度内进入同一套单步无工具收尾流程（`stopReason: 'wrapped_up'`）。滑动窗口可识别交替失败，即使中途有无关读取成功。撤回工具后继续请求工具会触发 `ToolLoopError`。
- [`TextGeneration`](src/text-generation/text-generation.ts) 要求文本非空并以 `stop` 结束。出现工具分片、流不完整、输出或推理超过各自上限时会拒绝结果（`TextGenerationRejected`）。
- [遥测](src/telemetry/collector.ts)单独记录执行区间与重试，不含会话正文。在[可空用量摘要](src/usage/provider-usage.ts)中，缺失计数保留为 `null`。缓存命中率仅纳入同时报告缓存输入量和对应输入总量的步骤。

## 边界与不变量

- **环境无关与策略无关。** `@mico/agent-core` 仅导入 `@mico/ai-providers` 与 `@mico/protocol`（零 Node 内置模块、零 Electron、零 `@mico/coding-agent` 依赖）。工具执行、审批策略与持久化日志均通过显式端口注入（[`contracts/tools.ts`](src/contracts/tools.ts)、[`contracts/events.ts`](src/contracts/events.ts)）。
- **严格包内领域分层。** `scripts/lint/architecture.mjs` 在 `packages/agent-core/src/` 内强制单向无环领域 DAG：`usage/`、`timing/`、`contracts/{errors,tools}`、`guards/tool-request-key.ts` 与 `loop/tool-call-ids.ts` 保持纯叶子；`contracts/` 仅依赖 `usage/`；`telemetry/`、`retry/` 与 `guards/` 彼此解耦且独立于 `loop/` 与 `text-generation/`；`loop/` 与 `text-generation/` 互不依赖（且 `loop/assistant-stream.ts` 与 `loop/tool-batch.ts` 通过 `loop/types.ts` 解耦）；包内模块不得导入入口汇总 [`src/index.ts`](src/index.ts)；生产模块不得导入 [`src/__tests__/test-helpers.ts`](src/__tests__/test-helpers.ts) 中的测试夹具。
- **TLA+ 形式化模型。** [`ModelStepRetry.tla`](models/ModelStepRetry.tla) 验证跨步骤与单步收尾的有界重试预算；[`RepeatedToolFailures.tla`](models/RepeatedToolFailures.tla) 验证连续与滑动窗口失败计数及不可逆工具撤回；[`ToolResultSettlement.tla`](models/ToolResultSettlement.tla) 验证重复调用 ID 与部分回调下的单次结算发布与按提交顺序重放。

## 验证

运行 `pnpm --filter @mico/agent-core test`、`pnpm --filter @mico/agent-core typecheck` 与 `pnpm run verify:tla`（检查 [`ModelStepRetry.tla`](models/ModelStepRetry.tla)、[`RepeatedToolFailures.tla`](models/RepeatedToolFailures.tla) 与 [`ToolResultSettlement.tla`](models/ToolResultSettlement.tla)）。实际回调与端口契约见 [`src/contracts/events.ts`](src/contracts/events.ts) 与 [`src/contracts/tools.ts`](src/contracts/tools.ts)。
