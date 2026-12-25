# @mico/agent-core

[English](README.md) · [架构与使用示例](../../docs/architecture/layered-harness.zh-CN.md) · [交互式架构浏览器](../../docs/diagrams/harness-explorer.html)

Mico 渐进式 Harness 架构的 L1 无策略核心运行时，基于 [`@mico/ai-providers`](../ai-providers/README.zh-CN.md) 的任意 `ChatProvider` 驱动模型回合与有状态会话。**硬边界**：运行时源码严禁引入 Node 内置模块、文件系统或持久化依赖（由 `architecture/process-imports` 强制执行）。需要工作区工具、审批、扩展与压缩时使用 [`@mico/coding-agent`](../coding-agent/README.zh-CN.md)。

## 入口选型

| 导出 | 状态归属与能力 | 适用场景 |
| --- | --- | --- |
| `runModelLoop` | 无状态单次循环；调用方管理 `messages`、`ExecutionJournal` 与 `prepareStep` | 持久化宿主（`CodingAgent`）、自定义编排与外部会话存储 |
| `createAgentController` | 封装 `runModelLoop` 的有状态 L1 控制器；内置内存历史或外部 `AgentHistoryPort`、单飞锁、`steer()`/`followUp()` 队列（`'all' \| 'one-at-a-time'`）、`subscribe()`、`abort()`、`waitForIdle()`、`reset()` | 内存代理、L2/L3 Harness 组合（`AgentHistoryPort`）、轻量无文件系统子代理 |
| `TextGeneration` | 单次有界纯文本助手（`generate()`、`dispose()`、`drain()`） | 会话标题、摘要等无工具受限文本生成 |

[模型循环](src/loop/model-loop.ts)管理步骤顺序。[响应流采集](src/loop/assistant-stream.ts)与[工具批次](src/loop/tool-batch.ts)通过[契约](src/contracts.ts)共享执行事实。完整使用示例见 [layered-harness.zh-CN.md](../../docs/architecture/layered-harness.zh-CN.md#level-1无策略核心循环micoagent-core)，导出清单见 [src/index.ts](src/index.ts)。

## 循环不变量与隐性陷阱

- **不可变性、来源归属与预算**：`runModelLoop` 绝不原地修改调用方传入的 `messages`，将 `ChatProvider` 的 `provider`/`modelId` 来源元数据标记到助手消息上，并在达到正整数 `maxSteps` 时于准备下一步前抛出 `StepLimitError`。传输重试（[`ModelStepRetry.tla`](models/ModelStepRetry.tla)）施加 `Retry-After` 上限守卫（`maxRetryAfterMs`，默认 `max(60s, maxDelayMs * 4)`），拒绝超限或非有限等待。
- **单次尝试卡顿看门狗（`stepStallTimeoutMs`）**：`runModelLoop` 与 `createAgentController` 接受可选正有限空闲超时（并由 L2/L3 Harness 经 `MinimalHarnessOptions` / `WorkspaceHarnessOptions` 透传），在 [`model-step-retry.ts`](src/loop/model-step-retry.ts) 中仅使用纯 Web/JS 全局 API（零 Node 内置模块）实现。每次收到流分片重置计时，并以单次尝试 `AbortSignal` 与 `provider.stream()` 及 `iterator.next()` 竞态，触发时执行干净的 `iterator.return()` 回收。首分片前卡顿（TTFT 悬挂）归一为 `maxAttempts` 预算内可重试的 `ProviderError('transport')`；首分片后卡顿则干净中止为 `ProviderError('transport')` 且绝不重试或重复输出（严格保持 [`ModelStepRetry.tla`](models/ModelStepRetry.tla) 不变量）。
- **截断工具调用防护（`finishReason: 'length'`）**：命中长度截断的工具调用绝不派发至 `registry`，而是立即以错误结算（`errorKind: 'execution'`）让模型缩减参数重试。纯文本 `length` 最多续写一次，再次超限抛 `OutputTokenLimitError`。
- **逐工具实时结算且无重复事件**：`ToolExecutionPort.executeBatch({ calls, signal, onOutputDelta, callbacks })` 接受单一请求对象。触发 `callbacks.onExecutionSettled` 时即时结算日志、`onToolResult`、`tool_execution_end` 与 UI chunk，同时 `AgentStep.toolResults` 与历史重放保持模型提交顺序；未实现回调的自定义 `ToolExecutionPort` 在批次结束兜底结算且不重复触发。
- **推理重放保留**：携带签名、脱敏内容或元数据的推理块即使可见文本为空也会保留在助手消息上。
- **零 ALS `TelemetryContext` 与严格 `null` / `0` 分离**：通过 `createTelemetryCollector().context` 采集无正文 `turn`/`model_step`/`tool_execution` Span、`onRetry`、TTFT、`thinkingEffort`/`toolChoice` 与 `NullableUsageSummary`（`complete` 要求每步均含输入与输出计数；`cacheHitRate` 仅按上报缓存读取步骤对齐后的总输入作分母），缺失字段严格为 `null`，绝不强转为 `0`。`AgentController` 默认透传 `collectPerformanceMetrics = true`。
- **步骤准备与 steering 提交顺序**：
  - `prepareStep(history, toolsAllowed, { step, toolsAllowed, maxSteps?, remainingSteps?, elapsedMs? })` 每逻辑步仅构造一次请求；收到首个 chunk 前的传输重试原样复用该请求。当 `toolsAllowed` 为 `false` 且 `cacheRetention !== 'none'` 时，`AgentController` 与 `runModelLoop` 均保留 `tools` 并附加 `toolChoice: 'none'` 以保持前缀缓存命中。
  - `prepareNextStep({ step, history, lastStep, toolsAllowed, maxSteps?, remainingSteps?, elapsedMs? })` 在步间异步运行，接收真实 `toolsAllowed` 且 `history` 已包含快照的待应用 steering（供步间压缩感知）。**陷阱**：`steering.apply()` 仅在 `prepareNextStep` 与 `prepareStep` **双双成功**后才同步提交。
  - `onAfterStep(step, { history, usage, maxSteps?, remainingSteps?, elapsedMs? })` 在 `onStep` 后执行。返回 `{ action: 'stop' }` 结束，或返回 `{ action: 'continue', continuationPrompt? }` 追加续跑提示（通过可选 `ExecutionJournal.recordContinuationPrompt` 记账，并经 `continuation_injected` 同步回 `AgentController`）。设置 `disableTools: true` 后，本次循环的所有剩余步骤均禁止工具派发，包括输出截断后的续写。
- **重复失败守卫（`RepeatedToolFailures`）**：连续 3 个完全相同的全错工具批次触发恢复提示；连续 5 个关闭工具（`toolsAllowed = false`）并要求总结（无视则抛 `ToolLoopError`）。20 条滑动窗口以相同的 3 次警告 / 5 次禁工具阈值升级跨工具交替失败振荡（如 `Edit(错) → Read(成) → Edit(同错)`）且不被无关读取成功清空；成功时按目标作用域清理精确调用或同路径/命令的失败记录（[`RepeatedToolFailures.tla`](models/RepeatedToolFailures.tla)）。

## 控制器与有界文本契约

- **外部历史组合（`AgentHistoryPort`）**：L2/L3 Harness（`createMinimalHarness`、`createWorkspaceHarness`）通过 `SessionTree` 支持的 `AgentHistoryPort`（`getMessages`、`append`、可选 `replace`/`flush`/`reset`）与 `onBeforeRun`/`onBeforePass`/`onAfterRun` 直接组合复用 `createAgentController`，零重复队列/转向/取消逻辑。
- **队列语义**：`steer(text)` 在下一个已结算步注入；`followUp(text)` 在正常完成后自动排空、遇取消或错误暂停；`continue()` 从 `user`/`tool` 或排队 `assistant` 尾部续跑；`clearQueues()` 清空队列。
- **`TextGeneration`**：拒绝工具调用、未完整结束的流、超出 `maxOutputChars` 的正文及超出独立 `maxReasoningChars`（默认 `max(maxOutputChars * 2, 32_000)`）的推理输出（`TextGenerationRejected`）。支持可选 `telemetry`、`telemetrySpanName` 与 `onUsage`（挂载 `telemetry` 或 `onUsage` 时自动启用 `collectPerformanceMetrics: true`）；通过 `dispose()` 取消、`drain()` 等待结算。

## 包级验证

在仓库根目录执行 `pnpm --filter @mico/agent-core test`、`pnpm --filter @mico/agent-core typecheck` 或 `pnpm --filter @mico/agent-core test:coverage`。
