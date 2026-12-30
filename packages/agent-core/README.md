# @mico/agent-core

[简体中文](README.zh-CN.md) · [Code walkthrough](../../docs/architecture/layered-harness.md#code-walkthroughs) · [Interactive explorer](../../docs/diagrams/harness-explorer.html)

The model loop and bounded text generation share [execution contracts](src/execution/contracts.ts), retries and telemetry. Both work with a [ChatProvider](../ai-providers/README.md) and run without Node built-ins. The [kernel](../coding-agent/README.md) and the [assembled runtime](../agent-runtime/README.md) supply their own tool registries and journals.

## Entry points

| [Public export](src/index.ts) | Use it for | Ownership |
| --- | --- | --- |
| [`runAgent`](src/loop/model-loop.ts) | Ergonomic multi-step agent loop returning an `AgentRunResult` | Accepts `provider`, `messages`, optional `tools` (or `registry`), `prepareStep`, `failureGuard` and `onEvent`. |
| [`runModelLoop`](src/loop/model-loop.ts) | Low-level model loop over an explicit `ToolExecutionPort` | Caller supplies messages, provider, thinking effort and abort signal. Optional callbacks receive chunks, events and settled steps. |
| [`createToolExecutor`](src/loop/tool-executor.ts) | Build a `ToolExecutionPort` from lightweight inline `AgentToolDefinition` handlers | Dispatches parallel read-only tools and sequential mutating tools with zero external dependencies. |
| [`TextGeneration`](src/text-generation.ts) / [`generateText`](src/text-generation.ts) | Tool-free titles, summaries and other bounded text | Shares `ModelStepRetry` and stall watchdog with the model loop. Cancel with `dispose()` and await `drain()`. |

## Step ordering

1. **Prepare.** The loop copies the input history. Before each additional step it checks `maxSteps`, snapshots steering and awaits `prepareNextStep`. The synchronous `prepareStep` projects the request. Only then does `steering.apply()` commit the included corrections.
2. **Stream.** [ModelStepRetry](src/execution/model-step-retry.ts) reuses the prepared request for eligible errors before the first chunk. `maxAttempts - 1` retries are shared across the run. `maxRetryAfterMs` bounds server-directed waits. An optional `stepStallTimeoutMs` watchdog covers stream creation and gaps between chunks. A stall after any chunk ends the attempt without replay.
3. **Journal.** [Stream collection](src/loop/assistant-stream.ts) preserves provider and model provenance, including signed or redacted reasoning with empty visible text. The loop records the accepted model step before tool dispatch. Reused tool call IDs within one step receive distinct local IDs. The assistant metadata retains the original mapping. Ambiguous overlapping inputs fail before dispatch.
4. **Settle.** [Tool batches](src/loop/tool-batch.ts) call `ToolExecutionPort.executeBatch({ calls, signal, onOutputDelta, callbacks, pauseTimer })`. The host reports starts before effects. Each settlement is journaled before observers and UI output. The loop publishes missing callbacks at batch end and keeps `AgentStep.toolResults` in assistant submission order.
5. **Continue or stop.** `onAfterStep` runs after `onStep`. Return `{ action: 'stop' }` to finish or `{ action: 'continue', continuationPrompt, disableTools: true }` for a text-only correction. The optional journal records injected prompts. Cached tool declarations may stay visible with `toolChoice: 'none'`. Execution remains blocked.

## Pauses, usage and nested calls

A tool can call `pauseTimer(reason)` and invoke the returned resume function when an approval wait ends. The third argument to `onAfterStep` offers the same pause control for a decision after a checkpoint. Overlapping waits count once. The outer boundaries emit `loop_paused` and `loop_resumed`. Step contexts separate active `elapsedMs` from `pausedMs` and report cumulative `totalUsage` and `toolCallsCount`. The latter counts top-level tool results.

`ToolExecution.structuredContent` can carry JSON to callers. Deltas can attribute nested progress to a `parentToolCallId` with `nestedCall` phases `start`, `delta`, `paused_approval` and `end`. Nested events do not consume additional model steps.

## Failure boundaries

- Invalid, disabled or truncated calls settle as errors without starting. A text-only `length` finish permits one recovery before `OutputTokenLimitError`.
- If another step is needed after a positive integer `maxSteps`, the default is `StepLimitError`. An `onStepLimit` callback can return `{ action: 'wrap_up', prompt }` with a nonblank prompt to allow one extra tool-free step. A blank prompt, `throw` or another overrun fails.
- [Repeated failures](src/loop/repeated-tool-failures.ts) trigger a warning at three and disable tools at five. A sliding window catches interleaved failures even when unrelated reads succeed. Further calls after withdrawal raise `ToolLoopError`.
- `TextGeneration` requires non-empty text and a `stop` finish. Tool parts, incomplete streams and output or reasoning over their separate limits cause rejection.
- [Telemetry](src/execution/telemetry.ts) records spans and retries separately from conversation content. In a nullable usage summary, missing counters stay `null`. Cache hit rate uses only steps that reported cached input and aligned input totals.

## Verification

Run `pnpm --filter @mico/agent-core test` and `pnpm --filter @mico/agent-core typecheck`. The [retry](models/ModelStepRetry.tla) and [failure guard](models/RepeatedToolFailures.tla) models describe bounded protocol behavior. See [execution contracts](src/execution/contracts.ts) for the actual callback types.
