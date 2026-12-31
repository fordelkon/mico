# @mico/agent-core

[简体中文](README.zh-CN.md) · [Code walkthrough](../../docs/architecture/layered-harness.md#code-walkthroughs) · [Interactive explorer](../../docs/diagrams/harness-explorer.html)

The model loop and bounded text generation share [execution contracts](src/execution/contracts.ts), retries and telemetry. Both work with a [ChatProvider](../ai-providers/README.md) and run without Node built-ins. The [coding-agent harness](../coding-agent/README.md) supplies its own tool registry, session runtime, and journals.

## Entry points

| [Public export](src/index.ts) | Use it for | Ownership |
| --- | --- | --- |
| [`runModelLoop`](src/loop/model-loop.ts) | Multi-step model loop over an explicit `ToolExecutionPort` returning an `AgentRunResult` | Caller supplies `provider`, `messages`, optional `registry`, `prepareStep`, `failureGuard`, thinking effort and abort signal. A single optional `onEvent` callback receives incremental stream and lifecycle `AgentEvent` updates. |
| [`TextGeneration`](src/text-generation.ts) / [`generateText`](src/text-generation.ts) | Tool-free titles, summaries and other bounded text | Shares `ModelStepRetry` and stall watchdog with the model loop. Cancel with `dispose()` and await `drain()`. |

`runModelLoop` resolves with an `AgentRunResult` (`text`, `messages`, `steps`, `toolTraces`, `usage`, `stopReason`: `'completed' | 'stopped_by_hook' | 'wrapped_up'`).

## Step ordering

1. **Prepare.** The loop copies the input history. Before each step it checks `maxSteps` and `maxDurationMs`, snapshots message-only steering (`SteeringSnapshot`) after step 1 and awaits `prepareStep(context)` (sync or async, with `history`, `toolsAllowed`, `step`, `lastStep` and loop progress) to project the request, optionally returning `replaceHistory` (for example, after mid-turn compaction). Only then does `steering.apply()` commit the included corrections.
2. **Stream.** [ModelStepRetry](src/execution/model-step-retry.ts) reuses the prepared request for eligible errors before the first chunk. `maxAttempts - 1` retries are shared across the run. `maxRetryAfterMs` bounds server-directed waits. An optional `stepStallTimeoutMs` watchdog covers stream creation and gaps between chunks. A stall after any chunk ends the attempt without replay.
3. **Journal.** [Stream collection](src/loop/assistant-stream.ts) preserves provider and model provenance, including signed or redacted reasoning with empty visible text. The loop records the accepted model step before tool dispatch. Reused tool call IDs within one step receive distinct local IDs. The assistant metadata retains the original mapping. Ambiguous overlapping inputs fail before dispatch.
4. **Settle.** [Tool batches](src/loop/tool-batch.ts) call `ToolExecutionPort.executeBatch({ calls, signal, onOutputDelta, callbacks, pauseTimer })`. The host reports starts before effects. Each settlement is journaled before observers and UI output. The loop publishes missing callbacks at batch end and keeps `AgentStep.toolResults` in assistant submission order.
5. **Continue or stop.** `onAfterStep` runs after `onEvent` receives `step_end` and receives `pendingContinuations` (planned loop continuations tagged with `ContinuationSource`: `'output_recovery' | 'failure_guard' | 'hook' | 'wrap_up'`). Return `{ action: 'stop' }` to finish with `'stopped_by_hook'`, `{ action: 'continue', continuationPrompt }` to continue with tools, or `{ action: 'wrap_up', continuationPrompt, allowStepOverrun? }` with a nonblank prompt to withdraw tools for a single tool-free synthesis step (`allowStepOverrun` defaults to `false`; pass `true` to opt into one grace step beyond `maxSteps`). After that wrap-up step, `onAfterStep` runs as an observer and the loop closes with `stopReason: 'wrapped_up'`. Injected prompts emit `continuation_injected` and reach the optional journal's `recordContinuationPrompt` with optional `source`. Cached tool declarations may stay visible with `toolChoice: 'none'`. Execution remains blocked.

## Pauses, usage and nested calls

A tool can call `pauseTimer(reason)` and invoke the returned resume function when an approval wait ends. The third argument to `onAfterStep` offers the same pause control for a decision after a checkpoint. Overlapping waits count once. The outer boundaries emit `loop_paused` and `loop_resumed`. Step contexts separate active `elapsedMs` from `pausedMs` and report cumulative `totalUsage` and `toolCallsCount`. The latter counts top-level tool results.

`ToolExecution.structuredContent` can carry JSON to callers. Deltas can attribute nested progress to a `parentToolCallId` with `nestedCall` phases `start`, `delta`, `paused_approval` and `end`. Nested events do not consume additional model steps.

## Failure boundaries

- Invalid, disabled or truncated calls settle as errors without starting. A text-only `length` finish permits one recovery before `OutputTokenLimitError`.
- Positive integer `maxSteps` and positive finite `maxDurationMs` (active time excluding `pauseTimer` intervals) raise `StepLimitError` (`limit: 'steps'` or `'time'`) before starting another step. Returning `{ action: 'wrap_up', continuationPrompt, allowStepOverrun? }` with a nonblank prompt from `onAfterStep` runs one tool-free synthesis step and closes the run with `stopReason: 'wrapped_up'` (even if truncated); `allowStepOverrun` defaults to `false` and `true` opts into one grace step beyond `maxSteps` while `maxDurationMs` still applies. A blank `continuationPrompt` throws `RangeError`.
- [Repeated failures](src/loop/repeated-tool-failures.ts) trigger a warning at three and disable tools at five, entering the same single-step tool-free wrap-up within `maxSteps` (`stopReason: 'wrapped_up'`). A sliding window catches interleaved failures even when unrelated reads succeed. Further tool calls after withdrawal raise `ToolLoopError`.
- `TextGeneration` requires non-empty text and a `stop` finish. Tool parts, incomplete streams and output or reasoning over their separate limits cause rejection.
- [Telemetry](src/execution/telemetry.ts) records spans and retries separately from conversation content. In a nullable usage summary, missing counters stay `null`. Cache hit rate uses only steps that reported cached input and aligned input totals.

## Verification

Run `pnpm --filter @mico/agent-core test` and `pnpm --filter @mico/agent-core typecheck`. The [retry](models/ModelStepRetry.tla) and [failure guard](models/RepeatedToolFailures.tla) models describe bounded protocol behavior. See [execution contracts](src/execution/contracts.ts) for the actual callback types.
