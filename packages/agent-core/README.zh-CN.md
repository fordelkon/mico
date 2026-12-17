# @mico/agent-core

[English](README.md) · [渐进架构设计](../../docs/harness-architecture.zh-CN.md) · [交互式架构浏览器](../../docs/diagrams/harness-explorer.html)

`@mico/agent-core` 是 Mico [渐进式 Harness 架构](../../docs/harness-architecture.zh-CN.md)的 Level-1 无策略核心运行时。它基于 [`@mico/ai-providers`](../ai-providers/README.zh-CN.md) 的任意 `ChatProvider` 驱动模型回合与有状态代理会话，且运行时源码**零 Node 内置模块依赖**（由 `architecture/process-imports` 规则强制约束）。如果需要面向项目工作区的文件工具、技能、审批、扩展与上下文压缩，请使用 [`@mico/coding-agent`](../coding-agent/README.zh-CN.md)。

## 选择入口

| 入口 | 状态与持久化归属 | 队列、并发与事件 | 适用场景 |
| --- | --- | --- | --- |
| `runModelLoop` | 无状态单次执行循环；调用方持有 `messages`、持久化日志（`ExecutionJournal`）与请求投影（`prepareStep`） | 由调用方提供 `getSteering`、`emit`、`onEvent`、`onStep`、`onToolResult` 与 `AbortSignal` | 耐用宿主（`CodingAgent`）、自定义编排循环、外部会话存储 |
| `createAgentController` | 封装 `runModelLoop` 的 Level-1 有状态 Mini Harness；内置 `messages`、累计 `AggregatedUsage` 与 `getState()` | 内置单飞执行锁、`steer()` / `followUp()` 队列（`'all' \| 'one-at-a-time'`）、`subscribe()` 广播、`abort()`、`waitForIdle()`、`reset()` | 内存对话代理、轻量子代理、非文件系统工具代理 |
| `TextGeneration` | 单次有界纯文本助手（`generate()`、`dispose()`、`drain()`） | 拒绝工具调用、未完成流与超出 `maxOutputChars` 的输出（`TextGenerationRejected`） | 会话标题、摘要等有界无工具文本生成 |

## 执行单次模型循环（`runModelLoop`）

![Agent 循环执行流程与安全门禁](../../docs/diagrams/harness/02-execution-workflow.zh-CN.svg)

`runModelLoop` 返回 `Promise<void>` 且绝不原地修改调用方传入的 `messages` 数组。通过 `emit` 消费流式 UI 分片，通过 `onEvent`（`AgentEvent`）订阅结构化生命周期事件，并通过 `onStep` 观察每个已完成步骤。

```ts
import { runModelLoop } from '@mico/agent-core'
import type { ChatProvider } from '@mico/ai-providers'

export async function answer(provider: ChatProvider, question: string, signal: AbortSignal) {
  const chunks: string[] = []
  await runModelLoop({
    provider,
    messages: [{ role: 'user', parts: [{ type: 'text', text: question }] }],
    thinkingEffort: 'none',
    maxSteps: 8,
    signal,
    emit(chunk) {
      if (chunk.type === 'text-delta') chunks.push(chunk.delta)
    }
  })
  return chunks.join('')
}
```

### 循环不变量与生命周期钩子

- **步数预算（`maxSteps` / `StepLimitError`）**：传入正整数 `maxSteps` 以限制模型派发次数。达到 `maxSteps` 后会在准备或派发下一步前抛出 `StepLimitError`。
- **截断工具调用防护与输出续写**：当模型响应以 `finishReason: 'length'` 结束且包含工具调用时，这些调用绝不会派发给 `registry`，而是立即以错误结果（`errorKind: 'execution'`）结算，让模型在下一步改用精简参数重试。纯文本的 `length` 响应最多执行一次有界续写，再次触顶时抛出 `OutputTokenLimitError`。
- **工具完成实时结算与完整兜底**：当 `registry.executeBatch` 回调 `callbacks.onExecutionSettled` 时，每个工具在完成瞬间即触发 `journal.recordToolExecutionSettled`、`onToolResult`、`onEvent({ type: 'tool_execution_end', ... })` 与 UI 分片输出，同时 `AgentStep.toolResults` 及重放的 `tool` 历史严格保持助手提交顺序。若自定义 `ToolExecutionPort` 未调用 `onExecutionSettled`，批次结束后的兜底结算路径仍会对每个尚未结算的调用补调 `journal.recordToolExecutionSettled`、`onToolResult`、`tool_execution_end` 与 UI 分片输出，且绝不重复触发。
- **推理重放保留**：携带脱敏标记、签名或 `providerMetadata` 的推理分片即使可见 `text` 为空，也会保留在助手消息中。
- **结构化事件、轨迹、用量与零-ALS 遥测**：`onEvent` 持续推送 `agent_start`、`step_start`、`text_delta`、`thinking_delta`、`tool_call`、`tool_execution_start`、`tool_execution_update`、`tool_execution_end`、`steering_applied`、`continuation_injected`、`retry`、`step_end` 与 `agent_end`（累计用量 `AggregatedUsage` 通过 `emptyAggregatedUsage` / `addProviderUsage` 汇总）。传入显式 `TelemetryContext`（由 `createTelemetryCollector` 构建）可零 `AsyncLocalStorage`、零 Node 内置依赖地采集无正文 `turn` / `model_step` / `tool_execution` Span、TTFT、步耗与 `NullableUsageSummary`（`complete | partial | missing`，严格区分 `null` 与 `0`）。`ToolExecutionTrace` 保留结构化 `details`、`errorKind` 与 `durationMs`。
- **步骤准备与状态流转**：
  - `prepareStep(history, toolsAllowed)` 为每个逻辑步骤构建一次请求（`PreparedStepInput`：`messages`、`tools`、`cacheRetention`、`sessionId`、`maxTokens`、`temperature` 与 `collectPerformanceMetrics`）；在收到任意 Provider 分片前的传输重试会原样复用该请求。
  - `prepareNextStep(context: NextStepContext)`（`{ step, history, lastStep, toolsAllowed }`）在循环继续时的步骤间隙异步运行。`NextStepContext` 会传入重复失败熔断器当前的真实 `toolsAllowed` 状态，并在运行前将快照到的 steering 消息预先并入 `history`（便于回合内压缩或历史替换感知待注入的纠正内容），而 `steering.apply()` 仍仅在 `prepareNextStep` 与 `prepareStep` 均成功完成后才真正提交。
  - `onAfterStep(step, { history, usage })` 在 `onStep` 之后运行；返回 `{ action: 'stop' }` 可在发送 `agent_end` 后干净结束，返回 `{ action: 'continue', continuationPrompt? }` 则可请求继续执行下一步（并可通过 `continuation_injected` 事件同步将续跑提示写入 `AgentController` 历史）。
- **重复失败熔断与实时纠正（Steering）**：连续三次完全相同且全部出错的工具批次会注入恢复提示；连续五次会禁用工具（`toolsAllowed = false`）并要求总结（若模型仍强行调用工具则抛出 `ToolLoopError`）；纯失败批次流中的 A→B→A→B 振荡同样触发滑动窗口恢复提示，且不干扰包含成功调用的轮询。`getSteering` 在已结算的步骤边界快照待注入的用户文本，并在请求准备成功后通过同步 `apply()` 提交一次。

## Level-1 有状态 Mini Harness（`createAgentController`）

`createAgentController` 在 `runModelLoop` 之上提供单飞执行保护、内置会话历史、Steering 与 Follow-up 队列（`'all'` 或 `'one-at-a-time'`）、累计 token 用量、事件广播订阅与取消协调。

```ts
import { createAgentController } from '@mico/agent-core'
import { createFauxChatProvider, fauxResponse } from '@mico/ai-providers'

const provider = createFauxChatProvider({
  responses: [fauxResponse('Hello from Mico!')]
})

const agent = createAgentController({
  provider,
  systemPrompt: 'Be concise.',
  maxSteps: 6,
  cacheRetention: 'short',
  sessionId: 'demo-session'
})

const unsubscribe = agent.subscribe((event) => {
  if (event.type === 'text_delta') console.log(event.delta)
})

const result = await agent.prompt('Say hello')
unsubscribe()
console.log(result.text, result.usage.totalTokens)
```

可使用 `agent.steer(text)` 在下一个已结算步骤注入回合内纠正；`agent.followUp(text)` 排队后续回合（正常完成后自动排空，中止或报错时暂停）；`agent.continue()` 从 `user`、`tool` 或带待处理队列的 `assistant` 尾部恢复；`agent.clearQueues()` 清空队列；`agent.abort()` / `agent.waitForIdle()` 协调取消；`agent.getState()` 读取状态快照；`agent.reset()` 在运行间隙重置状态。

## 有界文本生成

对于有长度上限的标题或摘要生成，`TextGeneration.generate` 返回纯文本，并拒绝工具调用、未完成流以及超过调用方字符上限的输出（抛出 `TextGenerationRejected`）。持有方可通过 `dispose()` 取消在途请求并用 `drain()` 等待结算。详见[公开导出](src/index.ts)与 [Provider 指南](../ai-providers/README.zh-CN.md)。

## 验证本包

在工作区根目录运行 `pnpm --filter @mico/agent-core test`、`pnpm --filter @mico/agent-core typecheck` 或 `pnpm --filter @mico/agent-core test:coverage`。覆盖率报告位于 `packages/agent-core/coverage/index.html`。
