# @mico/agent-core

[English](README.md) · [代码导览](../../docs/architecture/layered-harness.zh-CN.md#代码导览) · [回合生命周期](../../docs/diagrams/mico-runtime-workflow.zh-CN.html)

模型循环与有界文本生成共用[执行契约](src/execution/contracts.ts)、重试和遥测。两者都通过 [ChatProvider](../ai-providers/README.zh-CN.md) 调用模型，无需 Node 内置模块。[编程代理框架](../coding-agent/README.zh-CN.md)提供自身的工具注册表、会话运行时和日志。

## 入口选型

| [公开导出](src/index.ts) | 用途 | 职责 |
| --- | --- | --- |
| [`runModelLoop`](src/loop/model-loop.ts) | 基于显式 `ToolExecutionPort`、返回 `AgentRunResult` 的多步模型循环 | 调用方传入 `provider`、`messages`、可选 `registry`、`prepareStep`、`failureGuard`、思考力度与取消信号。单个可选的 `onEvent` 回调统一接收增量流式与生命周期 `AgentEvent` 事件。 |
| [`TextGeneration`](src/text-generation.ts) / [`generateText`](src/text-generation.ts) | 不依赖工具的标题、摘要及其他有界文本 | 与模型循环共用 `ModelStepRetry` 与停顿监控；通过 `dispose()` 取消并 `drain()` 收尾。 |

`runModelLoop` 返回 `AgentRunResult`（包含 `text`、`messages`、`steps`、`toolTraces`、`usage` 与 `stopReason`：`'completed' | 'stopped_by_hook' | 'wrapped_up'`）。

## 步骤顺序

1. **准备。** 循环复制输入历史。每一步之前检查 `maxSteps` 与 `maxDurationMs`，首步之后获取仅含消息的纠正快照（`SteeringSnapshot`）并等待同步或异步的 `prepareStep(context)`（接收 `history`、`toolsAllowed`、`step`、`lastStep` 及循环进度）生成请求视图；`prepareStep` 还可选择返回 `replaceHistory`（例如在回合内压缩后替换工作历史）。只有准备成功后，`steering.apply()` 才会提交已包含的纠正。
2. **流式接收。** 首个分片前出现可重试错误时，[ModelStepRetry](src/execution/model-step-retry.ts) 复用已准备的请求。整次运行共享 `maxAttempts - 1` 次重试额度。`maxRetryAfterMs` 限制服务端指定的等待时长。可选的 `stepStallTimeoutMs` 监控流创建耗时及分片之间的停顿。收到分片后再发生停顿会结束尝试，不自动重放。
3. **写日志。** [流收集器](src/loop/assistant-stream.ts)保留 provider 和模型来源，并保留可见文本为空的签名推理或已脱敏推理。循环先记录已接受的模型步骤再派发工具。 同一步内重复出现的工具调用 ID 会获得独立标识，原始映射保存在助手消息元数据中。无法区分的交错输入在派发前拒绝。
4. **结算。** [工具批次](src/loop/tool-batch.ts)调用 `ToolExecutionPort.executeBatch({ calls, signal, onOutputDelta, callbacks, pauseTimer })`。宿主在副作用前报告开始。每个结算结果先写日志再通知观察者和界面。批次结束时补发缺失的结算通知，`AgentStep.toolResults` 保持助手提交顺序。
5. **继续或停止。** `onAfterStep` 在 `onEvent` 收到 `step_end` 之后运行，并在上下文中接收 `pendingContinuations`（按 `ContinuationSource` 标记为 `'output_recovery' | 'failure_guard' | 'hook' | 'wrap_up'` 的计划续写）。返回 `{ action: 'stop' }` 以 `'stopped_by_hook'` 结束，返回 `{ action: 'continue', continuationPrompt }` 继续带工具执行，或返回带非空提示的 `{ action: 'wrap_up', continuationPrompt, allowStepOverrun? }` 撤回工具并执行一次无工具收尾步骤（`allowStepOverrun` 默认为 `false`，传入 `true` 可申请超出 `maxSteps` 的一次宽限步骤）。该收尾步骤完成后，`onAfterStep` 作为观察者运行，随后循环以 `stopReason: 'wrapped_up'` 结束。注入的提示会发出 `continuation_injected` 并写入可选日志的 `recordContinuationPrompt`，两者均可附带可选 `source`。缓存中的工具声明可以随 `toolChoice: 'none'` 保留，运行时仍会阻止执行。

## 暂停、用量与嵌套调用

工具请求可通过 `pauseTimer(reason)` 暂停计时，等待审批结束后调用返回的恢复函数。`onAfterStep` 的第三个参数提供相同的暂停能力，适用于保存检查点后等待决定。重叠暂停只计算一次，最外层边界发出 `loop_paused` 和 `loop_resumed`。步骤上下文分别报告扣除暂停的 `elapsedMs`、`pausedMs`、累计 `totalUsage` 和按顶层工具结果数累计的 `toolCallsCount`。

`ToolExecution.structuredContent` 可向调用方提供结构化 JSON。嵌套调用通过 `parentToolCallId` 和 `nestedCall` 更新进度，阶段包括 `start`、`delta`、`paused_approval` 和 `end`。嵌套事件不会增加模型步数。

## 失败边界

- 无效、禁用或截断的调用直接以错误结算，不会启动。纯文本遇到 `length` 结束标志时允许续写一次，再超限触发 `OutputTokenLimitError`。
- 正整数 `maxSteps` 与正有限数 `maxDurationMs`（扣除 `pauseTimer` 暂停间隔的活动时间）在需要继续下一步前抛出 `StepLimitError`（`limit: 'steps'` 或 `'time'`）。`onAfterStep` 返回带非空提示的 `{ action: 'wrap_up', continuationPrompt, allowStepOverrun? }` 会执行一次无工具收尾步骤并以 `stopReason: 'wrapped_up'` 结束（即使被输出上限截断也不再续写）；`allowStepOverrun` 默认为 `false`，传入 `true` 可申请超出 `maxSteps` 的一次宽限步骤，但 `maxDurationMs` 仍持续生效。`continuationPrompt` 为空抛出 `RangeError`。
- [重复失败](src/loop/repeated-tool-failures.ts)达到三次时发出警告，五次时禁用工具并在 `maxSteps` 额度内进入同一套单步无工具收尾流程（`stopReason: 'wrapped_up'`）。滑动窗口可识别交替失败，即使中途有无关读取成功。撤回工具后继续请求工具会触发 `ToolLoopError`。
- `TextGeneration` 要求文本非空并以 `stop` 结束。出现工具分片、流不完整、输出或推理超过各自上限时会拒绝结果。
- [遥测](src/execution/telemetry.ts)单独记录执行区间与重试，不含会话正文。可空用量摘要中，缺失计数保留为 `null`。缓存命中率仅纳入同时报告缓存输入量和对应输入总量的步骤。

## 验证

运行 `pnpm --filter @mico/agent-core test` 与 `pnpm --filter @mico/agent-core typecheck`。[重试](models/ModelStepRetry.tla)与[失败保护](models/RepeatedToolFailures.tla)模型描述有界协议行为。实际回调类型见[执行契约](src/execution/contracts.ts)。
