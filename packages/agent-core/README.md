# @mico/agent-core

[简体中文](README.zh-CN.md) · [Code walkthrough](../../docs/architecture/layered-harness.md#code-walkthroughs) · [Turn lifecycle](../../docs/diagrams/mico-runtime-workflow.html) · [Formal verification](../../docs/architecture/evaluation-and-verification.md#formal-verification-tla)

Environment-neutral, policy-free L1 model loop and bounded text generation sharing [contracts](src/contracts/events.ts), retries, telemetry, usage accounting, and timing primitives. Both work with a [ChatProvider](../ai-providers/README.md) and depend only on `@mico/ai-providers` and `@mico/protocol` — with zero Node built-ins, Electron, or `@mico/coding-agent` imports. The [coding-agent harness](../coding-agent/README.md) supplies its own tool registry, session runtime, and journals.

## Entry points

| [Public export](src/index.ts) | Use it for | Ownership |
| --- | --- | --- |
| [`runModelLoop`](src/loop/model-loop.ts) | Multi-step model loop over an explicit `ToolExecutionPort` returning an `AgentRunResult` | Caller supplies `provider`, `messages`, optional `registry`, `prepareStep`, `failureGuard`, thinking effort and abort signal. A single optional `onEvent` callback receives incremental stream and lifecycle `AgentEvent` updates. |
| [`TextGeneration`](src/text-generation/text-generation.ts) | Tool-free titles, summaries and other bounded text | Shares `ModelStepRetry` and `streamProviderAttempt` stall watchdog with the model loop. Cancel with `dispose()` and await `drain()`. |

`runModelLoop` resolves with an `AgentRunResult` (`text`, `messages`, `steps`, `toolTraces`, `usage`, `stopReason`: `'completed' | 'stopped_by_hook' | 'wrapped_up'`).

## Key modules

| Module | Ownership |
| --- | --- |
| [`src/loop/model-loop.ts`](src/loop/model-loop.ts) / [`src/loop/assistant-stream.ts`](src/loop/assistant-stream.ts) / [`src/loop/tool-batch.ts`](src/loop/tool-batch.ts) / [`src/loop/tool-call-ids.ts`](src/loop/tool-call-ids.ts) / [`src/loop/types.ts`](src/loop/types.ts) | Multi-step loop orchestration (`runModelLoop`), provider stream collection (`readAssistantStream`), step-local call-ID disambiguation (`StepToolCallIds`), ordered tool batch dispatch and settlement (`prepareToolBatch`), and loop/hook contracts. |
| [`src/text-generation/text-generation.ts`](src/text-generation/text-generation.ts) | Bounded tool-free generation (`TextGeneration`, `TextGenerationRequest`) enforcing output, reasoning, and stream caps with `dispose()` cancellation and `drain()` settlement independent of `loop/`. |
| [`src/retry/model-step-retry.ts`](src/retry/model-step-retry.ts) / [`src/retry/stall-watchdog.ts`](src/retry/stall-watchdog.ts) | Turn-scoped pre-chunk retry budget (`ModelStepRetry`) and per-attempt TTFT/inter-chunk idle watchdog (`streamProviderAttempt`) shared by `loop/` and `text-generation/`. |
| [`src/telemetry/types.ts`](src/telemetry/types.ts) / [`src/telemetry/spans.ts`](src/telemetry/spans.ts) / [`src/telemetry/collector.ts`](src/telemetry/collector.ts) | Content-free explicit `TelemetryContext` spans (`startTurnSpan`, `startModelStepSpan`, `createToolSpanTracker`), retry emission, failure classification, and run summary collection (`createTelemetryCollector`). |
| [`src/guards/repeated-tool-failures.ts`](src/guards/repeated-tool-failures.ts) / [`src/guards/tool-request-key.ts`](src/guards/tool-request-key.ts) | Consecutive and sliding-window failure guard (`RepeatedToolFailures`, `FailureGuardOptions`) and canonical tool-request keying (`toolRequestKey`, `stableStringify`). |
| [`src/contracts/errors.ts`](src/contracts/errors.ts) / [`src/contracts/tools.ts`](src/contracts/tools.ts) / [`src/contracts/events.ts`](src/contracts/events.ts) | Domain error classes (`OutputTokenLimitError`, `StepLimitError`, `ToolLoopError`, `TextGenerationRejected`), tool dispatch/trace ports (`ToolExecutionPort`, `ToolExecution`, `ToolOutputDelta`), and lifecycle/journal contracts (`AgentEvent`, `AgentRunResult`, `ExecutionJournal`, `RetryEvent`). |
| [`src/usage/provider-usage.ts`](src/usage/provider-usage.ts) | Pure usage normalization, cumulative aggregation (`addProviderUsage`), and strict nullable summaries (`summarizeStepUsages`, `NullableUsageSummary`). |
| [`src/timing/abort.ts`](src/timing/abort.ts) / [`src/timing/turn-clock.ts`](src/timing/turn-clock.ts) | Pure leaf abort linking/racing/waiting helpers and pausable active-time turn clock (`createTurnClock`) separating active `elapsedMs` from `pausedMs`. |

## Step ordering

1. **Prepare.** The loop copies the input history. Before each step it checks `maxSteps` and `maxDurationMs`, snapshots message-only steering (`SteeringSnapshot`) after step 1 and awaits `prepareStep(context)` (sync or async, with `history`, `toolsAllowed`, `step`, `lastStep` and loop progress) to project the request, optionally returning `replaceHistory` (for example, after mid-turn compaction). Only then does `steering.apply()` commit the included corrections.
2. **Stream.** [`ModelStepRetry`](src/retry/model-step-retry.ts) reuses the prepared request for eligible errors before the first chunk. `maxAttempts - 1` retries are shared across the run. `maxRetryAfterMs` bounds server-directed waits. An optional `stepStallTimeoutMs` watchdog in [`stall-watchdog.ts`](src/retry/stall-watchdog.ts) covers stream creation and gaps between chunks. A stall after any chunk ends the attempt without replay.
3. **Journal.** [Stream collection](src/loop/assistant-stream.ts) preserves provider and model provenance, including signed or redacted reasoning with empty visible text. The loop records the accepted model step before tool dispatch. Reused tool call IDs within one step receive distinct local IDs via [`StepToolCallIds`](src/loop/tool-call-ids.ts). The assistant metadata retains the original mapping. Ambiguous overlapping inputs fail before dispatch.
4. **Settle.** [Tool batches](src/loop/tool-batch.ts) call `ToolExecutionPort.executeBatch({ calls, signal, onOutputDelta, callbacks, pauseTimer })`. The host reports starts before effects. Each settlement is journaled before observers and UI output. The loop publishes missing callbacks at batch end and keeps `AgentStep.toolResults` in assistant submission order.
5. **Continue or stop.** `onAfterStep` runs after `onEvent` receives `step_end` and receives `pendingContinuations` (planned loop continuations tagged with `ContinuationSource`: `'output_recovery' | 'failure_guard' | 'hook' | 'wrap_up'`). Return `{ action: 'stop' }` to finish with `'stopped_by_hook'`, `{ action: 'continue', continuationPrompt }` to continue with tools, or `{ action: 'wrap_up', continuationPrompt, allowStepOverrun? }` with a nonblank prompt to withdraw tools for a single tool-free synthesis step (`allowStepOverrun` defaults to `false`; pass `true` to opt into one grace step beyond `maxSteps`). After that wrap-up step, `onAfterStep` runs as an observer and the loop closes with `stopReason: 'wrapped_up'`. Injected prompts emit `continuation_injected` and reach the optional journal's `recordContinuationPrompt` with optional `source`. Cached tool declarations may stay visible with `toolChoice: 'none'`. Execution remains blocked.

## Pauses, usage and nested calls

A tool can call `pauseTimer(reason)` and invoke the returned resume function when an approval wait ends. The third argument to `onAfterStep` offers the same pause control for a decision after a checkpoint. Overlapping waits count once through [`createTurnClock`](src/timing/turn-clock.ts). The outer boundaries emit `loop_paused` and `loop_resumed`. Step contexts separate active `elapsedMs` from `pausedMs` and report cumulative `totalUsage` and `toolCallsCount`. The latter counts top-level tool results.

`ToolExecution.structuredContent` can carry JSON to callers. Deltas can attribute nested progress to a `parentToolCallId` with `nestedCall` phases `start`, `delta`, `paused_approval` and `end`. Nested events do not consume additional model steps.

## Failure boundaries

- Invalid, disabled or truncated calls settle as errors without starting. A text-only `length` finish permits one recovery before `OutputTokenLimitError`.
- Positive integer `maxSteps` and positive finite `maxDurationMs` (active time excluding `pauseTimer` intervals) raise `StepLimitError` (`limit: 'steps'` or `'time'`) before starting another step. Returning `{ action: 'wrap_up', continuationPrompt, allowStepOverrun? }` with a nonblank prompt from `onAfterStep` runs one tool-free synthesis step and closes the run with `stopReason: 'wrapped_up'` (even if truncated); `allowStepOverrun` defaults to `false` and `true` opts into one grace step beyond `maxSteps` while `maxDurationMs` still applies. A blank `continuationPrompt` throws `RangeError`.
- [Repeated failures](src/guards/repeated-tool-failures.ts) trigger a warning at three and disable tools at five, entering the same single-step tool-free wrap-up within `maxSteps` (`stopReason: 'wrapped_up'`). A sliding window catches interleaved failures even when unrelated reads succeed. Further tool calls after withdrawal raise `ToolLoopError`.
- [`TextGeneration`](src/text-generation/text-generation.ts) requires non-empty text and a `stop` finish. Tool parts, incomplete streams and output or reasoning over their separate limits cause rejection (`TextGenerationRejected`).
- [Telemetry](src/telemetry/collector.ts) records spans and retries separately from conversation content. In a [nullable usage summary](src/usage/provider-usage.ts), missing counters stay `null`. Cache hit rate uses only steps that reported cached input and aligned input totals.

## Boundaries and invariants

- **Environment-neutral & policy-free.** `@mico/agent-core` imports only `@mico/ai-providers` and `@mico/protocol` (zero Node built-ins, Electron, or `@mico/coding-agent` dependencies). Tool execution, approval policy, and durable journaling are injected through explicit ports ([`contracts/tools.ts`](src/contracts/tools.ts), [`contracts/events.ts`](src/contracts/events.ts)).
- **Strict internal domain layers.** `scripts/lint/architecture.mjs` enforces an acyclic domain DAG inside `packages/agent-core/src/`: `usage/`, `timing/`, `contracts/{errors,tools}`, `guards/tool-request-key.ts`, and `loop/tool-call-ids.ts` stay pure leaves; `contracts/` depends only on `usage/`; `telemetry/`, `retry/`, and `guards/` stay decoupled from `loop/`, `text-generation/`, and each other; `loop/` and `text-generation/` stay mutually independent (with `loop/assistant-stream.ts` and `loop/tool-batch.ts` decoupled via `loop/types.ts`); no internal module imports [`src/index.ts`](src/index.ts); and production modules cannot import test fixtures from [`src/__tests__/test-helpers.ts`](src/__tests__/test-helpers.ts).
- **Formal TLA+ models.** [`ModelStepRetry.tla`](models/ModelStepRetry.tla) verifies bounded retry budgets across steps and single-step wrap-up; [`RepeatedToolFailures.tla`](models/RepeatedToolFailures.tla) verifies consecutive/sliding-window failure tracking and irreversible withdrawal; [`ToolResultSettlement.tla`](models/ToolResultSettlement.tla) verifies once-only settlement publication and submission-order replay under reused IDs and partial callbacks.

## Verification

Run `pnpm --filter @mico/agent-core test`, `pnpm --filter @mico/agent-core typecheck`, and `pnpm run verify:tla` (checks [`ModelStepRetry.tla`](models/ModelStepRetry.tla), [`RepeatedToolFailures.tla`](models/RepeatedToolFailures.tla), and [`ToolResultSettlement.tla`](models/ToolResultSettlement.tla)). See [`src/contracts/events.ts`](src/contracts/events.ts) and [`src/contracts/tools.ts`](src/contracts/tools.ts) for the callback and port contracts.
