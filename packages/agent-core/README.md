# @mico/agent-core

[简体中文](README.zh-CN.md) · [Harness architecture](../../docs/harness-architecture.md) · [Interactive explorer](../../docs/diagrams/harness-explorer.html)

`@mico/agent-core` is the Level-1 policy-free core runtime of Mico's [progressive harness architecture](../../docs/harness-architecture.md). It runs model turns and stateful agent sessions against any `ChatProvider` from [`@mico/ai-providers`](../ai-providers/README.md) with **zero Node built-in dependencies** in runtime source (enforced by `architecture/process-imports`). For a project coding session with filesystem tools, skills, approvals, extensions, and context compaction, use [`@mico/coding-agent`](../coding-agent/README.md).

## Choosing an entry point

| Entry point | Model & state ownership | Queues, concurrency & events | Best for |
| --- | --- | --- | --- |
| `runModelLoop` | Stateless single-run loop; caller owns `messages`, durability (`ExecutionJournal`), and request projection (`prepareStep`) | Caller supplies `getSteering`, `emit`, `onEvent`, `onStep`, `onToolResult`, and `AbortSignal` | Durable hosts (`CodingAgent`), custom orchestration loops, and external session stores |
| `createAgentController` | Stateful Level-1 mini harness wrapping `runModelLoop`; owns in-memory `messages` or composes an external `AgentHistoryPort`, cumulative `AggregatedUsage`, and `getState()` | Built-in single-flight guard, `steer()` / `followUp()` queues (`'all' \| 'one-at-a-time'`), `subscribe()` broadcasting, `abort()`, `waitForIdle()`, `reset()` | In-memory chat agents, L2/L3 harness composition (`AgentHistoryPort`), lightweight subagents, and non-filesystem tool agents |
| `TextGeneration` | Single-shot bounded text helper (`generate()`, `dispose()`, `drain()`) | Rejects tool calls, incomplete streams, and output beyond `maxOutputChars` (`TextGenerationRejected`) | Conversation titles, summaries, and other bounded tool-free text |

## Run a model turn (`runModelLoop`)

![Agent loop execution workflow and safety gates](../../docs/diagrams/harness/02-execution-workflow.svg)

`runModelLoop` returns a `Promise<void>` without mutating the caller's `messages` array. Read streamed UI chunks from `emit`, subscribe to structured lifecycle events via `onEvent` (`AgentEvent`), and observe completed steps via `onStep`.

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

### Loop invariants and hooks

- **Step budgets (`maxSteps` / `StepLimitError`)**: Supply a positive integer `maxSteps` to bound model dispatches. Reaching `maxSteps` throws `StepLimitError` before preparing or dispatching another step.
- **Truncated tool-call guard and output recovery**: When a model response ends with `finishReason: 'length'` and contains tool calls, those calls are never dispatched to `registry`. Each call settles immediately as an error (`errorKind: 'execution'`) so the model can retry with concise arguments on the next step. Text-only `length` responses run at most one bounded continuation before throwing `OutputTokenLimitError`.
- **Real-time tool settlement with complete fallback**: When `registry.executeBatch` invokes `callbacks.onExecutionSettled`, each tool immediately triggers `journal.recordToolExecutionSettled`, `onToolResult`, `onEvent({ type: 'tool_execution_end', ... })`, and its UI chunk as it finishes, while `AgentStep.toolResults` and replayed `tool` history remain in assistant submission order. When a custom `ToolExecutionPort` omits `onExecutionSettled`, the batch-end fallback path still invokes `journal.recordToolExecutionSettled`, `onToolResult`, `tool_execution_end`, and UI chunk emission for every unsettled execution without double-emitting.
- **Reasoning replay preservation**: Redacted, signed, or metadata-carrying reasoning parts are retained on assistant messages even when their visible `text` is empty.
- **Structured events, traces, usage, and zero-ALS telemetry**: `onEvent` streams `agent_start`, `step_start`, `text_delta`, `thinking_delta`, `tool_call`, `tool_execution_start`, `tool_execution_update`, `tool_execution_end`, `steering_applied`, `continuation_injected`, `retry`, `step_end`, and `agent_end` (with `AggregatedUsage` computed via `emptyAggregatedUsage` / `addProviderUsage`). Pass an explicit `TelemetryContext` (created via `createTelemetryCollector`) to capture content-free `turn` / `model_step` / `tool_execution` spans, TTFT, latencies, and `NullableUsageSummary` (`complete | partial | missing`, keeping unavailable usage strictly `null` vs `0`) with zero `AsyncLocalStorage` or Node built-ins. `ToolExecutionTrace` preserves structured `details`, `errorKind`, and `durationMs`.
- **Step preparation and transitions**:
  - `prepareStep(history, toolsAllowed)` builds each logical request once (`PreparedStepInput`: `messages`, `tools`, `cacheRetention`, `sessionId`, `maxTokens`, `temperature`, and `collectPerformanceMetrics`); transport retries reuse that exact request before any provider chunk arrives.
  - `prepareNextStep(context: NextStepContext)` (`{ step, history, lastStep, toolsAllowed }`) runs asynchronously between steps when the loop continues. `NextStepContext` passes the real `toolsAllowed` state from the repeated-failure guard and includes snapshotted steering messages in `history` before `prepareNextStep` runs (allowing mid-turn compaction or history replacement to account for pending steering), while `steering.apply()` still commits only after both `prepareNextStep` and `prepareStep` succeed.
  - `onAfterStep(step, { history, usage })` runs after `onStep`; return `{ action: 'stop' }` to finish cleanly after emitting `agent_end`, or `{ action: 'continue', continuationPrompt? }` to request another step (optionally appending an attributed continuation prompt synced to `AgentController` history via `continuation_injected`).
- **Repeated failure guard and steering**: Three identical consecutive all-error tool batches trigger a recovery prompt; five disable tools (`toolsAllowed = false`) and request a summary (`ToolLoopError` if ignored); unbroken all-error A→B→A→B oscillations also trigger a sliding-window recovery prompt without restricting successful polling. `getSteering` snapshots pending user text at settled step boundaries and commits via synchronous `apply()` once after request preparation succeeds.

## Level-1 stateful mini harness (`createAgentController`)

`createAgentController` wraps `runModelLoop` with single-flight execution, owned or pluggable conversation history (`AgentHistoryPort`), steering and follow-up queues (`'all'` or `'one-at-a-time'`), cumulative token usage, subscriber broadcasting, and cancellation. Higher-level harnesses (such as `@mico/coding-agent`'s `createMinimalHarness` and `createWorkspaceHarness`) pass a `SessionTree`-backed `AgentHistoryPort` (`getMessages`, `append`, optional `replace`/`flush`/`reset`) and lifecycle hooks (`onBeforeRun`, `onBeforePass`, `onAfterRun`) to compose `AgentController` directly without duplicating queue, steering, or abort logic.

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

Use `agent.steer(text)` to inject mid-turn corrections at the next settled step, `agent.followUp(text)` to queue subsequent turns drained automatically on clean completion (and paused on abort or error), `agent.continue()` to resume from a `user`, `tool`, or queued `assistant` tail, `agent.clearQueues()` to discard queued prompts, `agent.abort()` / `agent.waitForIdle()` to coordinate cancellation, `agent.getState()` to inspect a snapshot, and `agent.reset()` to clear state between runs.

## Bounded text generation

For a bounded title or summary, `TextGeneration.generate` returns plain text and rejects tool calls, incomplete streams, and output beyond the caller's character limit (`TextGenerationRejected`). The owner can cancel outstanding requests with `dispose()` and await their settlement with `drain()`. See the [public exports](src/index.ts) and [provider guide](../ai-providers/README.md).

## Verify this package

From the workspace root, run `pnpm --filter @mico/agent-core test`, `pnpm --filter @mico/agent-core typecheck`, or `pnpm --filter @mico/agent-core test:coverage`. Open `packages/agent-core/coverage/index.html` for the package suite's coverage report.
