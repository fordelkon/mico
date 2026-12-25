# @mico/agent-core

[简体中文](README.zh-CN.md) · [Architecture & walkthroughs](../../docs/architecture/layered-harness.md) · [Interactive explorer](../../docs/diagrams/harness-explorer.html)

Level-1 policy-free core runtime running model turns and stateful agent sessions against any `ChatProvider` from [`@mico/ai-providers`](../ai-providers/README.md). **Hard boundary**: runtime source MUST remain free of Node built-ins, filesystem access, and storage (enforced by `architecture/process-imports`). For workspace tools, approvals, extensions, and compaction, see [`@mico/coding-agent`](../coding-agent/README.md).

## Entry points

| Export | Ownership & scope | Use when |
| --- | --- | --- |
| `runModelLoop` | Stateless single-run loop; caller owns `messages`, `ExecutionJournal`, and `prepareStep` | Durable hosts (`CodingAgent`), custom orchestration, external stores |
| `createAgentController` | Stateful L1 controller over `runModelLoop`; owns in-memory messages or external `AgentHistoryPort`, single-flight lock, `steer()` / `followUp()` queues (`'all' \| 'one-at-a-time'`), `subscribe()`, `abort()`, `waitForIdle()`, `reset()` | Headless agents, L2/L3 harness composition (`AgentHistoryPort`), lightweight non-FS subagents |
| `TextGeneration` | Single-shot bounded text (`generate()`, `dispose()`, `drain()`) | Titles, summaries, or other tool-free bounded text |

The [loop](src/loop/model-loop.ts) owns step ordering. [Stream collection](src/loop/assistant-stream.ts) and [tool batches](src/loop/tool-batch.ts) share execution facts through [contracts](src/contracts.ts). See [layered-harness.md](../../docs/architecture/layered-harness.md#level-1-policy-free-core-loop-micoagent-core) for usage examples and [src/index.ts](src/index.ts) for exact exports.

## Loop invariants and silent traps

- **Immutability, provenance & budgets**: `runModelLoop` never mutates caller `messages`, stamps `ChatProvider` `provider`/`modelId` provenance onto assistant messages, and throws `StepLimitError` at positive integer `maxSteps` before preparing another step. Transport retries ([`ModelStepRetry.tla`](models/ModelStepRetry.tla)) enforce a `Retry-After` ceiling (`maxRetryAfterMs`, default `max(60s, maxDelayMs * 4)`), aborting over-ceiling or non-finite waits.
- **Per-attempt stall watchdog (`stepStallTimeoutMs`)**: Optional positive finite idle timeout on `runModelLoop` and `createAgentController` (forwarded from L2/L3 harnesses via `MinimalHarnessOptions` / `WorkspaceHarnessOptions`), implemented in [`model-step-retry.ts`](src/loop/model-step-retry.ts) using pure Web/JS globals (zero Node built-ins). Resets on every received stream chunk and races both `provider.stream()` and `iterator.next()` against a per-attempt `AbortSignal` with clean `iterator.return()` teardown. Pre-chunk stalls (TTFT hangs) normalize to retryable `ProviderError('transport')` within `maxAttempts`; post-chunk stalls abort cleanly as `ProviderError('transport')` without retrying or duplicating output (preserving [`ModelStepRetry.tla`](models/ModelStepRetry.tla)).
- **Truncated tool calls (`finishReason: 'length'`)**: Never dispatched to `registry`. Every truncated tool call settles immediately as an error (`errorKind: 'execution'`) so the model can retry concisely. Text-only `length` responses run at most one bounded continuation before throwing `OutputTokenLimitError`.
- **Real-time settlement without double-emit**: `ToolExecutionPort.executeBatch({ calls, signal, onOutputDelta, callbacks })` accepts one request object. When `callbacks.onExecutionSettled` is called, each tool triggers `journal.recordToolExecutionSettled`, `onToolResult`, `tool_execution_end`, and its UI chunk immediately while `AgentStep.toolResults` and replayed `tool` history stay in assistant submission order. Custom `ToolExecutionPort`s omitting `onExecutionSettled` still settle at batch end without double-emitting.
- **Reasoning replay preservation**: Redacted, signed, or metadata-carrying reasoning parts stay on assistant messages even when visible `text` is empty.
- **Zero-ALS `TelemetryContext` & strict `null` vs `0` usage**: Pass `createTelemetryCollector().context` for content-free `turn` / `model_step` / `tool_execution` spans, `onRetry`, TTFT, `thinkingEffort`/`toolChoice`, and `NullableUsageSummary` (`complete` requires input + output on every step; `cacheHitRate` divides `cachedInputTokens` only by cache-reporting steps' aligned total input). Missing fields stay strictly `null`, never `0`. `AgentController` sets `collectPerformanceMetrics = true` on `PreparedStepInput`.
- **Step preparation & steering commit order**:
  - `prepareStep(history, toolsAllowed, { step, toolsAllowed, maxSteps?, remainingSteps?, elapsedMs? })` builds each logical request once; transport retries reuse it before any chunk arrives. Both `AgentController` and `runModelLoop` preserve `tools` with `toolChoice: 'none'` when `toolsAllowed` is `false` and `cacheRetention !== 'none'` to keep the cached prefix warm.
  - `prepareNextStep({ step, history, lastStep, toolsAllowed, maxSteps?, remainingSteps?, elapsedMs? })` runs asynchronously between steps with real `toolsAllowed` and snapshotted steering visible in `history` (for mid-turn compaction). **Trap**: `steering.apply()` commits synchronously ONLY after BOTH `prepareNextStep` and `prepareStep` succeed.
  - `onAfterStep(step, { history, usage, maxSteps?, remainingSteps?, elapsedMs? })` runs after `onStep`. Return `{ action: 'stop' }` to finish or `{ action: 'continue', continuationPrompt? }` to inject an attributed continuation (persisted via optional `ExecutionJournal.recordContinuationPrompt` and synced via `continuation_injected`). Include `disableTools: true` to block dispatch for the rest of this loop, including output-length recovery.
- **Repeated failure guard (`RepeatedToolFailures`)**: 3 identical consecutive all-error batches inject a recovery prompt; 5 set `toolsAllowed = false` and request a summary (`ToolLoopError` if ignored). A 20-entry sliding window escalates cross-tool interleaved oscillations (e.g. `Edit(fail) -> Read(ok) -> Edit(same fail)`) at the same 3-warn / 5-disable thresholds without resetting on unrelated reads; target-scoped clearing purges matching exact-call or path/command failures on success ([`RepeatedToolFailures.tla`](models/RepeatedToolFailures.tla)).

## Controller & bounded text contracts

- **External history composition (`AgentHistoryPort`)**: Higher-level harnesses (`createMinimalHarness`, `createWorkspaceHarness`) inject `SessionTree`-backed `getMessages`, `append`, optional `replace`/`flush`/`reset`, plus `onBeforeRun`/`onBeforePass`/`onAfterRun` directly into `createAgentController` instead of duplicating queue/steering/abort loops.
- **Queue semantics**: `steer(text)` delivers at the next settled step; `followUp(text)` drains automatically on clean completion and pauses on abort or error; `continue()` resumes from a `user`, `tool`, or queued `assistant` tail; `clearQueues()` discards queued items.
- **`TextGeneration`**: Rejects tool calls, incomplete streams, text over `maxOutputChars`, and reasoning over separate `maxReasoningChars` (default `max(maxOutputChars * 2, 32_000)`) with `TextGenerationRejected`. Accepts optional `telemetry`, `telemetrySpanName`, and `onUsage` (auto-enabling `collectPerformanceMetrics: true` when `telemetry` or `onUsage` is attached). Cancel via `dispose()` and await via `drain()`.

## Verify this package

Run `pnpm --filter @mico/agent-core test`, `pnpm --filter @mico/agent-core typecheck`, or `pnpm --filter @mico/agent-core test:coverage` from the workspace root.
